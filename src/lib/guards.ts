// Middleware guards the plugin registers on core routes (src/api/middlewares.ts). Every guard fails
// closed: a lookup error answers 503 rather than letting the request through.
import type { MedusaNextFunction, MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { addressLockKey, type MedusaAddress } from "./address"
import { agecheckDeps } from "./deps"
import { agecheckLogger } from "./events"
import { orderHoldState } from "./fulfilment"
import { exemptMetadataKeys } from "./requirement"
import { ADDRESS_LOCKED_MESSAGE, heldMessage } from "./messages"
import { markDraftConversionPlacedWhileOff } from "./off-marks"
import { AGECHECK_METADATA_PREFIX, AGECHECK_STATUS_KEY, KEYS } from "./types"

const isAgeCheckKey = (key: string) => key.startsWith(AGECHECK_METADATA_PREFIX)
const canonical = (v: unknown) => JSON.stringify(v ?? null)
const bodyOf = (req: MedusaRequest) => ((req as any).validatedBody ?? req.body ?? {}) as Record<string, unknown>
const query = (req: MedusaRequest) => req.scope.resolve(ContainerRegistrationKeys.QUERY)

const UNAVAILABLE = "Could not check this order's age verification. Try again in a minute."

/**
 * The AgeCheck keys a metadata patch would add, change or remove on an entity whose metadata is
 * `current` (port of Zavro agecheckMetadataChanges). Medusa merges a metadata patch ("" deletes a
 * key), but null or {} skip the merge and replace the whole object.
 */
export function agecheckMetadataChanges(current: Record<string, unknown> | null | undefined, patch: unknown): string[] {
  if (patch === undefined) return []
  const before = current ?? {}
  const sent = patch && typeof patch === "object" && !Array.isArray(patch) ? (patch as Record<string, unknown>) : {}
  const replaces = Object.keys(sent).length === 0
  const keys = new Set([...Object.keys(before), ...Object.keys(sent)].filter(isAgeCheckKey))
  return [...keys]
    .filter((key) => {
      const after = replaces ? undefined : key in sent ? (sent[key] === "" ? undefined : sent[key]) : before[key]
      return canonical(before[key]) !== canonical(after)
    })
    .sort()
}

function refuse(res: MedusaResponse, status: number, body: Record<string, unknown>): void {
  res.status(status).json(body)
}

/**
 * POST /store/carts and POST /store/carts/:id: a shopper may not add, change or remove any
 * agecheck_* key (the cart's stamp is the plugin's alone), and while exempt sales channels exist,
 * may not move a cart to another channel (Medusa's cart update does not match the channel to the
 * publishable key).
 */
export async function storeCartGuard(req: MedusaRequest, res: MedusaResponse, next: MedusaNextFunction): Promise<void> {
  const body = bodyOf(req)
  const cartId = (req.params as Record<string, string>)?.id
  const touchesMetadata = body.metadata !== undefined
  const touchesChannel = body.sales_channel_id !== undefined
  if (!touchesMetadata && !touchesChannel) return next()
  let current: { metadata?: Record<string, unknown> | null; sales_channel_id?: string | null } = {}
  if (cartId) {
    try {
      const { data } = await query(req).graph({ entity: "cart", fields: ["id", "metadata", "sales_channel_id"], filters: { id: cartId } })
      if (!data?.[0]) return next()
      current = data[0]
    } catch {
      return refuse(res, 503, { type: "unavailable", message: "Could not check this cart. Try again in a minute." })
    }
  }
  const changed = touchesMetadata ? agecheckMetadataChanges(current.metadata, body.metadata) : []
  if (changed.length) {
    return refuse(res, 400, { type: "not_allowed", message: `Only age verification can set ${changed.join(", ")}.` })
  }
  let deps: ReturnType<typeof agecheckDeps> | null = null
  try {
    deps = agecheckDeps(req.scope)
  } catch {
    deps = null
  }
  const sent = body.metadata && typeof body.metadata === "object" ? (body.metadata as Record<string, unknown>) : {}
  const exemptKeys = deps ? exemptMetadataKeys(deps.options).filter((k) => sent[k] !== undefined && sent[k] !== "") : []
  if (exemptKeys.length) {
    return refuse(res, 400, { type: "not_allowed", message: `A cart can't set ${exemptKeys.join(", ")}.` })
  }
  if (touchesChannel && cartId) {
    const exempt = deps?.options.exemptSalesChannelIds ?? []
    if (exempt.length && body.sales_channel_id !== current.sales_channel_id) {
      return refuse(res, 400, { type: "not_allowed", message: "A cart's sales channel can't be changed." })
    }
  }
  next()
}

/** Whether a staff patch moves an order AgeCheck tracks to another ship-to (port of Zavro agecheckShipToChangeLocked). */
export function shipToChangeLocked(
  order: { metadata?: Record<string, unknown> | null; shipping_address?: MedusaAddress | null },
  patch: Record<string, unknown>
): boolean {
  const status = order.metadata?.[AGECHECK_STATUS_KEY]
  if (typeof status !== "string" || status === "") return false
  // Denied ship_to_mismatch: nothing was cleared, and restoring the verified address, then a retry, is the fix.
  if (status === "denied" && order.metadata?.[KEYS.reason] === "ship_to_mismatch") return false
  const before = order.shipping_address ?? {}
  const defined = Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined))
  return addressLockKey(before) !== addressLockKey({ ...before, ...defined })
}

/**
 * POST /admin/orders/:id: core's updateOrderWorkflow rewrites shipping_address and merges metadata
 * with no AgeCheck check, so a held order's ship-to is locked and its agecheck_* keys are the
 * plugin's alone (staff could otherwise write agecheck_status=cleared and ship it).
 */
export async function adminOrderUpdateGuard(req: MedusaRequest, res: MedusaResponse, next: MedusaNextFunction): Promise<void> {
  const body = bodyOf(req)
  const address = body.shipping_address
  const metadata = body.metadata
  const touchesAddress = !!address && typeof address === "object"
  if (!touchesAddress && metadata === undefined) return next()
  let order: { metadata?: Record<string, unknown> | null; shipping_address?: MedusaAddress | null } | undefined
  try {
    const { data } = await query(req).graph({
      entity: "order",
      fields: ["id", "metadata", "shipping_address.*"],
      filters: { id: (req.params as Record<string, string>).id },
    })
    order = data?.[0]
  } catch {
    return refuse(res, 503, { message: UNAVAILABLE })
  }
  if (!order) return next()
  if (touchesAddress && shipToChangeLocked(order, address as Record<string, unknown>)) {
    return refuse(res, 409, { code: "agecheck_address_locked", message: ADDRESS_LOCKED_MESSAGE })
  }
  const changed = agecheckMetadataChanges(order.metadata, metadata)
  if (changed.length) {
    return refuseMetadataLock(res, changed, " Use the Age verification panel on the order to retry.")
  }
  next()
}

function refuseMetadataLock(res: MedusaResponse, changed: string[], hint = ""): void {
  refuse(res, 409, {
    code: "agecheck_metadata_locked",
    message: `Only AgeCheck can change ${changed.join(", ")}: these keys decide whether a held order ships.${hint}`,
    keys: changed,
  })
}

/**
 * POST /admin/draft-orders and POST /admin/draft-orders/:id: both take order-level metadata, and
 * converting a draft keeps the same order row, so an agecheck_* key written on a draft would reach the
 * placed order (agecheck_status "cleared" would ship it without AgeCheck). A draft carries none.
 */
export async function adminDraftOrderGuard(req: MedusaRequest, res: MedusaResponse, next: MedusaNextFunction): Promise<void> {
  const metadata = bodyOf(req).metadata
  if (metadata === undefined) return next()
  const draftId = (req.params as Record<string, string>)?.id
  let current: Record<string, unknown> | null | undefined = {}
  if (draftId) {
    try {
      const { data } = await query(req).graph({ entity: "order", fields: ["id", "metadata"], filters: { id: draftId } })
      if (!data?.[0]) return next()
      current = data[0].metadata
    } catch {
      return refuse(res, 503, { message: UNAVAILABLE })
    }
  }
  const changed = agecheckMetadataChanges(current, metadata)
  if (changed.length) return refuseMetadataLock(res, changed)
  next()
}

/**
 * POST /admin/draft-orders/:id/convert-to-order in a process running with mode "off": once the route
 * answered 2xx, marks the order (a converted draft keeps its id) as placed while off
 * (off-marks.ts), so it is not held when the mode comes back on. Never refuses and never delays the
 * conversion; in any other mode it does nothing. Without the mark (a crash before it is written)
 * the order is only held later, and alerted.
 */
export async function draftConvertOffMark(req: MedusaRequest, res: MedusaResponse, next: MedusaNextFunction): Promise<void> {
  let deps: ReturnType<typeof agecheckDeps>
  try {
    deps = agecheckDeps(req.scope)
  } catch {
    return next()
  }
  const orderId = (req.params as Record<string, string>)?.id
  if (deps.options.mode === "off" && deps.offMarks && orderId) {
    res.on("finish", () => {
      if (res.statusCode < 200 || res.statusCode >= 300) return
      markDraftConversionPlacedWhileOff(deps, orderId).catch((err) => {
        agecheckLogger(req.scope).warn(
          `agecheck: could not record that order ${orderId} was converted while mode is off (${(err as Error)?.message ?? "error"}); it will be held when the mode is back on`
        )
      })
    })
  }
  next()
}

/** The order a fulfilment route acts on, or null when it acts on none. */
async function orderIdFor(req: MedusaRequest): Promise<string | null> {
  const path = req.baseUrl + req.path
  const params = req.params as Record<string, string>
  if (/^\/admin\/orders\/[^/]+\//.test(path)) return params.id ?? null
  if (/^\/admin\/fulfillments\/?$/.test(path)) {
    const orderId = bodyOf(req).order_id
    return typeof orderId === "string" && orderId ? orderId : null
  }
  if (/^\/admin\/fulfillments\/[^/]+\/shipment\/?$/.test(path)) {
    const { data } = await query(req).graph({ entity: "order_fulfillment", fields: ["order_id"], filters: { fulfillment_id: params.id } })
    return (data?.[0]?.order_id as string | undefined) ?? null
  }
  if (/^\/admin\/payments\/[^/]+\/capture\/?$/.test(path)) {
    const { data: payments } = await query(req).graph({ entity: "payment", fields: ["id", "payment_collection_id"], filters: { id: params.id } })
    const collectionId = payments?.[0]?.payment_collection_id
    if (!collectionId) return null
    const { data } = await query(req).graph({
      entity: "order_payment_collection",
      fields: ["order_id"],
      filters: { payment_collection_id: collectionId },
    })
    return (data?.[0]?.order_id as string | undefined) ?? null
  }
  return null
}

/**
 * The fulfilment block: every admin route that creates a fulfilment or a shipment (and, with
 * holdCapture, captures a payment) answers 409 agecheck_held unless the order is exempt or AgeCheck
 * cleared it (orderHoldState). The dashboard's Create fulfillment and Mark as shipped go through
 * these routes, and so does an OMS such as Navexa.
 */
export async function fulfilmentGuard(req: MedusaRequest, res: MedusaResponse, next: MedusaNextFunction): Promise<void> {
  const path = req.baseUrl + req.path
  let deps
  try {
    deps = agecheckDeps(req.scope)
  } catch {
    return refuse(res, 503, { code: "agecheck_unavailable", message: UNAVAILABLE })
  }
  if (/\/capture\/?$/.test(path) && !deps.options.holdCapture) return next()
  let state
  try {
    const orderId = await orderIdFor(req)
    if (!orderId) return next()
    state = await orderHoldState(req.scope, deps, orderId)
  } catch {
    return refuse(res, 503, { code: "agecheck_unavailable", message: UNAVAILABLE })
  }
  if (!state || state.cleared) return next()
  refuse(res, 409, { code: "agecheck_held", status: state.status, reason: state.reason, message: heldMessage(state.status) })
}

/** Workflows the generic runner would run past the guards above. */
export const DENIED_WORKFLOW_IDS = new Set([
  "create-order-fulfillment",
  "create-order-shipment",
  "mark-order-fulfillment-as-delivered-workflow",
  "create-fulfillment-workflow",
  "create-shipment-workflow",
  "mark-fulfillment-as-delivered-workflow",
  "update-order-workflow",
  // Order and draft metadata (adminDraftOrderGuard); a converted draft keeps its metadata.
  "create-orders",
  "update-draft-order",
  "convert-draft-order",
])

/** POST /admin/workflows-executions/:workflow_id/run: the generic runner never runs a guarded workflow. */
export async function workflowRunGuard(req: MedusaRequest, res: MedusaResponse, next: MedusaNextFunction): Promise<void> {
  const id = (req.params as Record<string, string>).workflow_id
  let holdCapture = false
  try {
    holdCapture = agecheckDeps(req.scope).options.holdCapture
  } catch {
    holdCapture = false
  }
  if (DENIED_WORKFLOW_IDS.has(id) || (holdCapture && id === "capture-payment-workflow")) {
    return refuse(res, 409, {
      code: "agecheck_workflow_blocked",
      message: `AgeCheck blocks running ${id} through the generic workflow runner: use its own admin route, where the age verification hold is checked.`,
    })
  }
  next()
}
