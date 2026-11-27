// The post-order AgeCheck path (port of Zavro lib/agecheck/release.ts, generalized): bind a placed
// order to its verification (the checkout pass via AttachOrder, or an order-bound verification plus
// an emailed link), ask whether it may ship (GetClearance) and record the answer in order metadata.
// Each run holds a per-order lock, so the order.placed subscriber, the webhook, the sweep and admin
// actions never interleave their read-modify-write metadata merges. Only exactly
// agecheck_status "cleared" ships; nothing here touches the merchant's own hold keys.
import { randomBytes } from "crypto"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { clean, isUsAddress, shipToHash, shipToOf } from "./address"
import { AgeCheckError, type AgeCheckClient } from "./client"
import { agecheckDeps, type AgeCheckDeps } from "./deps"
import { emitAlert, emitOrderUpdatedEvent, emitStatusChanged } from "./events"
import { allowedOrderReturnUrl, sendLinkLocked } from "./links"
import { loadOrder, orderSubject, type AgeCheckOrder } from "./load"
import { foreignAgeCheckKeys, isAgeCheckCleared, writeOrderMetadata } from "./order-metadata"
import { isLockTimeout, orderLockKey, withLock } from "./lock"
import { allowsTestRelease } from "./options"
import { evaluateRequirement } from "./requirement"
import { KEYS, type Address, type AgeCheckHoldStatus, type ConnectCode, type GetClearanceResponse, type Identity, type Verification } from "./types"

type Container = { resolve: (key: string) => any }

export type AgeCheckOutcome =
  /** Not guarded, not found, canceled, or an event for another verification. */
  | "skipped"
  | "cleared"
  | "already_cleared"
  | "pending"
  | "denied"
  /** Stays held until a person looks: the reason key says why. */
  | "held"
  /** retryClearance only: the order is not (or no longer) retryable. */
  | "refused"

export type AgeCheckRunOptions = {
  /** Default agecheckDeps(container). */
  deps?: AgeCheckDeps
  now?: () => Date
  /** How long to wait for the order's lock, in seconds. */
  lockTimeoutSeconds?: number
  /** Webhook only: the verification the event names; another one on the order is ignored. */
  verificationId?: string
}

const present = (v: unknown): v is string => typeof v === "string" && v !== ""

/** Reasons an order stays held for a person to resolve; the sweep skips them. */
export const AGECHECK_REVIEW_REASONS = [
  "no_verification_id",
  "no_ship_to",
  "invalid_ship_to",
  "clearance_rejected",
  "no_billing_name",
  "create_rejected",
  "create_refused",
] as const
type ReviewReason = (typeof AGECHECK_REVIEW_REASONS)[number]
const isReviewReason = (v: unknown): v is ReviewReason => (AGECHECK_REVIEW_REASONS as readonly unknown[]).includes(v)

/** AgeCheck answered in test mode where a live answer is required: the sweep keeps asking (spends nothing live). */
export const TEST_MODE_REASON = "test_mode_clearance"

type Run = {
  container: Container
  deps: AgeCheckDeps
  order: AgeCheckOrder
  client: AgeCheckClient | null
  now: () => Date
  logger: { info: (m: string) => void; warn: (m: string) => void }
  /** Only a CLEARED (or replayed) answer with livemode true clears the order, unless test release is allowed. */
  requireLivemode: boolean
  trigger: string
}

const meta = (run: Run): Record<string, unknown> => run.order.metadata ?? {}

function requireClient(run: Run): AgeCheckClient {
  if (!run.client) throw new AgeCheckError("unavailable", "agecheck fulfilment key is not configured")
  return run.client
}

const write = (run: Run, patch: Record<string, unknown>) => writeOrderMetadata(run.container, run.order, patch)

async function setStatus(run: Run, status: AgeCheckHoldStatus, extra: Record<string, unknown> = {}): Promise<void> {
  const changed = meta(run)[KEYS.status] !== status
  await write(run, { ...extra, [KEYS.status]: status })
  if (changed) {
    const reason = meta(run)[KEYS.reason]
    await emitStatusChanged(run.container, { order_id: run.order.id, status, reason: present(reason) ? reason : null }, run.deps.options.emitOrderUpdated)
  }
}

async function warn(run: Run, message: string, reason: string, extra: Record<string, unknown> = {}): Promise<void> {
  await emitAlert(run.container, {
    reason: "review",
    level: "warning",
    message,
    order_id: run.order.id,
    verification_id: present(meta(run)[KEYS.verificationId]) ? (meta(run)[KEYS.verificationId] as string) : undefined,
    code: reason,
    extra,
  })
}

/** Stays as it is (held or pending) with `reason` recorded and one warning. */
async function hold(run: Run, reason: ReviewReason | typeof TEST_MODE_REASON): Promise<AgeCheckOutcome> {
  if (meta(run)[KEYS.reason] === reason) return "held"
  await write(run, { [KEYS.reason]: reason })
  if (reason === TEST_MODE_REASON) {
    await emitAlert(run.container, {
      reason: "test_mode_clearance",
      level: "warning",
      order_id: run.order.id,
      message: "AgeCheck answered in test mode, which never ships an order: configure a live fulfilment key",
    })
  } else {
    await warn(run, "agecheck: order needs review; it stays held", reason)
  }
  return "held"
}

/** The cancel-order workflow, resolved lazily so unit tests need no core-flows. */
async function cancelOrder(container: Container, orderId: string): Promise<void> {
  const { cancelOrderWorkflow } = await import("@medusajs/medusa/core-flows")
  await cancelOrderWorkflow(container as any).run({ input: { order_id: orderId } })
}

/**
 * Denied: the order stays held and never ships. With deniedOrders "cancel" (the default; brief
 * platform ruling: failed check = cancel + refund) a live not_verified denial cancels the order,
 * which voids an authorized payment and refunds a captured one. Never on a test-mode answer.
 */
async function deny(run: Run, reason: string, extra: Record<string, unknown> = {}, livemode?: boolean): Promise<AgeCheckOutcome> {
  const m = meta(run)
  if (m[KEYS.status] === "cleared") return "already_cleared"
  if (m[KEYS.status] === "denied" && m[KEYS.reason] === reason && !Object.keys(extra).length) return "denied"
  await setStatus(run, "denied", { ...extra, [KEYS.reason]: reason })
  await warn(run, "agecheck: order denied; it never ships", reason)
  const { options } = run.deps
  // Woo rule: a test-mode denial never moves money, even where a test release is allowed.
  const live = livemode === true
  const canceledBefore = m[KEYS.denial] === "canceled"
  if (reason === "not_verified" && options.deniedOrders === "cancel" && live && run.order.status !== "canceled" && !canceledBefore) {
    try {
      await cancelOrder(run.container, run.order.id)
      run.order.status = "canceled"
      await write(run, { [KEYS.denial]: "canceled" })
      run.logger.info(`agecheck: order ${run.order.id} canceled after a failed age check`)
    } catch (err) {
      await write(run, { [KEYS.denial]: "cancel_failed" })
      await emitAlert(run.container, {
        reason: "denied_cancel_failed",
        level: "error",
        order_id: run.order.id,
        message: `the order failed its age check but could not be canceled automatically (${(err as Error)?.message ?? "error"}); cancel and refund it by hand`,
      })
    }
  } else if (reason === "not_verified" && !canceledBefore && m[KEYS.denial] !== "held") {
    await write(run, { [KEYS.denial]: "held" })
  }
  return "denied"
}

const newClearanceKey = (orderId: string) => `clr:${orderId}:${randomBytes(6).toString("hex")}`
const codeOf = (err: unknown): ConnectCode => (err instanceof AgeCheckError ? err.code : "unknown")

/** The first time a guarded checkout order shows up without any pre-payment row, per process. */
let notWiredAlerted = false

/** The order's billing name (shipping name when there is no billing address). */
function orderName(order: AgeCheckOrder): string {
  const a = order.billing_address?.first_name || order.billing_address?.last_name ? order.billing_address : order.shipping_address
  return clean(`${clean(a?.first_name)} ${clean(a?.last_name)}`)
}

/**
 * An order-bound verification (port of the Woo plugin's Binding::create): REQUIRED name check with
 * the billing name, the billing email for the emailed link, the billing address as residence when
 * complete, customer_ref for an account customer. Answers null once bound, else the outcome.
 */
async function createOrderBound(run: Run, shipTo: Address): Promise<{ outcome: AgeCheckOutcome | null; verification?: Verification }> {
  const { order } = run
  const name = orderName(order)
  if (!name) return { outcome: await hold(run, "no_billing_name") }
  const identity: Identity = { name }
  const email = clean(order.email).toLowerCase()
  if (email && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) && email.length <= 256) identity.email = email
  const residence = order.billing_address ? shipToOf(order.billing_address) : null
  if (residence) identity.residentialAddress = residence
  const attempt = Number(meta(run)[KEYS.createAttempt] ?? 0) || 0
  const returnUrl = await allowedOrderReturnUrl(run.deps, order.id)
  const customerRef = order.customer?.has_account && order.customer_id ? order.customer_id : undefined
  const client = requireClient(run)
  let v: Verification
  try {
    v = await client.createVerification({
      idempotencyKey: attempt ? `ov:${order.id}:${attempt}` : `ov:${order.id}`,
      identity,
      orderExternalId: order.id,
      shipTo,
      documentNameCheck: "DOCUMENT_NAME_CHECK_REQUIRED",
      ...(returnUrl ? { returnUrl } : {}),
      ...(customerRef ? { customerRef } : {}),
    })
  } catch (err) {
    switch (codeOf(err)) {
      case "already_exists": {
        const bound = await client.findByOrder(order.id)
        if (!bound) return { outcome: await deny(run, "order_bound_elsewhere") }
        await write(run, { [KEYS.verificationId]: bound.id, [KEYS.boundBy]: "adopted", [KEYS.attachedAt]: run.now().toISOString() })
        return { outcome: null, verification: bound }
      }
      case "invalid_argument":
        // A different request needs a different key.
        await write(run, { [KEYS.createAttempt]: String(attempt + 1) })
        return { outcome: await hold(run, "create_rejected") }
      case "failed_precondition":
        return { outcome: await hold(run, "create_refused") }
      default:
        throw err
    }
  }
  if (!v.id.startsWith("acv_")) throw new AgeCheckError("internal", "agecheck CreateVerification: unusable answer", undefined, "CreateVerification")
  await write(run, {
    [KEYS.verificationId]: v.id,
    [KEYS.boundBy]: "order",
    [KEYS.attachedAt]: run.now().toISOString(),
    [KEYS.reason]: "",
    [KEYS.linkState]: "",
    [KEYS.linkId]: "",
    [KEYS.linkExpiresAt]: "",
    [KEYS.linkKey]: "",
  })
  run.logger.info(`agecheck: order ${order.id} order-bound verification ${v.id} started`)
  return { outcome: null, verification: v }
}

/**
 * Binds the order to a verification when it has none: the checkout pass found by the order's cart
 * and ship-to, else an order-bound verification (after-payment, staff orders, or a host that never
 * wired the validate hook). Answers null once bound.
 */
async function bindLocked(run: Run): Promise<{ outcome: AgeCheckOutcome | null; verification?: Verification }> {
  if (present(meta(run)[KEYS.verificationId])) return { outcome: null }
  const shipTo = shipToOf(run.order.shipping_address)
  if (!shipTo) return { outcome: await hold(run, "no_ship_to") }
  if (!isUsAddress(shipTo)) return { outcome: await deny(run, "not_us") }
  const cartId = run.order.cart?.id
  if (cartId) {
    const row = await run.deps.cartChecks.find(cartId, shipToHash(cartId, shipTo))
    if (row?.verification_id && row.status !== "failed") {
      await write(run, { [KEYS.verificationId]: row.verification_id, [KEYS.boundBy]: "checkout" })
      return { outcome: null }
    }
    // Not on an admin retry: that is staff recovering an order (one placed while checks were off,
    // say), not a checkout that went around the hook.
    if (run.deps.options.mode === "pre-payment" && !row && !notWiredAlerted && run.trigger !== "admin") {
      const rows = await run.deps.cartChecks.listForCart(cartId)
      if (!rows.length) {
        notWiredAlerted = true
        await emitAlert(run.container, {
          reason: "validate_not_wired",
          level: "error",
          order_id: run.order.id,
          message:
            "a guarded checkout order was placed without a pre-payment age check: wire agecheckValidateCompleteCart into the host's completeCartWorkflow validate hook (see the README). The order is held and its shopper emailed a link.",
        })
      }
    }
  }
  return createOrderBound(run, shipTo)
}

/** AttachOrder's answers that a retry would only repeat. */
const ATTACH_FINAL = new Set<ConnectCode>(["failed_precondition", "already_exists", "invalid_argument", "not_found"])

/** null once the order is bound (now or before); otherwise the outcome that stopped it. */
async function attachLocked(run: Run): Promise<AgeCheckOutcome | null> {
  const { order } = run
  if (present(meta(run)[KEYS.attachedAt])) return null
  const verificationId = meta(run)[KEYS.verificationId]
  if (!present(verificationId)) return hold(run, "no_verification_id")
  const shipTo = shipToOf(order.shipping_address)
  if (!shipTo) return hold(run, "no_ship_to")
  const client = requireClient(run)
  try {
    await client.attachOrder({ idempotencyKey: `ao:${order.id}`, verificationId, orderExternalId: order.id, shipTo })
  } catch (err) {
    const code = codeOf(err)
    if (!ATTACH_FINAL.has(code)) throw err
    // Once `ao:` has expired (24h), a re-attach of the same order answers FAILED_PRECONDITION
    // (bound), and a changed ship-to INVALID_ARGUMENT or FAILED_PRECONDITION ship_to_changed: read who holds it.
    const boundHere = code !== "not_found" && (await client.getVerification(verificationId)).orderExternalId === order.id
    if (!boundHere) {
      const shipToChanged = err instanceof AgeCheckError && /ship_to_changed/.test(err.serverMessage || err.message)
      if (code === "invalid_argument" || shipToChanged) return hold(run, "invalid_ship_to")
      if (code === "not_found") return deny(run, "verification_not_found")
      return deny(run, code === "already_exists" ? "order_bound_elsewhere" : "verification_bound_elsewhere")
    }
  }
  await write(run, { [KEYS.attachedAt]: run.now().toISOString() })
  return null
}

/**
 * GetClearance consumes the clearance and the engine replays each answer under its key for 24h, so
 * the key is stored on the order before the call and reused until an answer is recorded (`freshKey`
 * replaces it first). A recorded HOLD or DENIED rotates it in the same write.
 */
async function releaseLocked(run: Run, opts: { freshKey?: boolean } = {}): Promise<AgeCheckOutcome> {
  const { order } = run
  if (meta(run)[KEYS.status] === "cleared") {
    // Never ask again (a second clearance answers DENIED); a re-sent webhook only re-drives the host.
    if (run.deps.options.emitOrderUpdated) await emitOrderUpdatedEvent(run.container, order.id)
    return "already_cleared"
  }
  const shipTo = shipToOf(order.shipping_address)
  if (!shipTo) return hold(run, "no_ship_to")
  const client = requireClient(run)
  const stored = meta(run)[KEYS.clearanceKey]
  const key = present(stored) && !opts.freshKey ? stored : newClearanceKey(order.id)
  if (key !== stored) await write(run, { [KEYS.clearanceKey]: key })
  let ans: GetClearanceResponse
  try {
    ans = await client.getClearance({ idempotencyKey: key, orderExternalId: order.id, shipTo })
  } catch (err) {
    // The stored key was used with another ship-to (the address changed mid-poll), or the engine
    // refuses the request: the key stays, and a person checks the address and retries.
    if (codeOf(err) === "invalid_argument") return hold(run, "clearance_rejected")
    throw err
  }
  // A test key's answers all carry livemode false: none ships, denies or rotates the key.
  if (run.requireLivemode && ans.livemode !== true) return hold(run, TEST_MODE_REASON)
  switch (ans.decision) {
    case "CLEARANCE_DECISION_CLEARED":
      await setStatus(run, "cleared", { [KEYS.clearedAt]: run.now().toISOString(), [KEYS.reason]: "" })
      return "cleared"
    case "CLEARANCE_DECISION_HOLD":
      await setStatus(run, "pending", { [KEYS.clearanceKey]: newClearanceKey(order.id), [KEYS.reason]: "" })
      return "pending"
    case "CLEARANCE_DECISION_DENIED":
      // replayed: a passed verification bound to this order and ship-to whose single-use clearance
      // is spent; only this store's keys spend it, so a CLEARED answer was lost before it was recorded.
      if (ans.reason === "replayed") {
        const at = run.now().toISOString()
        await setStatus(run, "cleared", { [KEYS.clearedAt]: at, [KEYS.replayedAt]: at, [KEYS.reason]: "" })
        run.logger.info(`agecheck: order ${order.id} clearance released on a replayed answer`)
        return "cleared"
      }
      return deny(run, ans.reason || "denied", { [KEYS.clearanceKey]: newClearanceKey(order.id) }, ans.livemode)
    default:
      throw new AgeCheckError("unimplemented", `agecheck GetClearance: unexpected decision ${ans.decision}`, undefined, "GetClearance")
  }
}

/**
 * AgeCheck errors that mean the key or the contract is wrong, which no later run gets past until a
 * person fixes it. Every other code only rethrows.
 */
const REFUSAL_CODES = new Set<ConnectCode>([
  "permission_denied",
  "unauthenticated",
  "unimplemented",
  "failed_precondition",
  "invalid_argument",
  "not_found",
  "already_exists",
  "out_of_range",
])

/** An AgeCheck answer that refused the call (recorded as release_error), not an outage. */
export const isAgeCheckRefusal = (err: unknown): boolean => err instanceof AgeCheckError && REFUSAL_CODES.has(err.code)

/** Records release_error on a held order once per failing spell and alerts; the caller rethrows. */
async function recordReleaseError(run: Run, err: unknown): Promise<void> {
  if (!(err instanceof AgeCheckError) || !isAgeCheckRefusal(err)) return
  const status = meta(run)[KEYS.status]
  if (meta(run)[KEYS.reason] === "release_error" || status === "cleared") return
  const rpc = err.rpc ?? "AgeCheck"
  const hint =
    err.code === "permission_denied" && rpc === "GetClearance"
      ? "; the fulfilment key likely lacks the agecheck:clearance scope"
      : err.code === "permission_denied" || err.code === "unauthenticated"
        ? "; check the fulfilment key (revoked, rotated or missing a scope)"
        : ""
  const message = `release failed: ${rpc} ${err.code}${hint}; the order stays held`
  run.logger.warn(`agecheck: order ${run.order.id} ${message} (${run.trigger})`)
  await emitAlert(run.container, {
    reason: "release_error",
    level: "error",
    order_id: run.order.id,
    verification_id: present(meta(run)[KEYS.verificationId]) ? (meta(run)[KEYS.verificationId] as string) : undefined,
    code: err.code,
    rpc,
    message,
    extra: { trigger: run.trigger },
  })
  if (status === "denied") return
  try {
    await write(run, { [KEYS.reason]: "release_error" })
  } catch {
    // The AgeCheck error is what the caller sees; the next failing run records the reason.
  }
}

/**
 * Drops the AgeCheck keys on the order that no run of this plugin wrote (foreignAgeCheckKeys: a
 * converted draft, an import, a script), so a typed agecheck_status "cleared" never answers
 * already_cleared without GetClearance. True when it dropped any.
 */
async function forgetForeignState(run: Run): Promise<boolean> {
  const foreign = foreignAgeCheckKeys(meta(run))
  if (!foreign.length) return false
  await write(run, Object.fromEntries(foreign.map((k) => [k, ""])))
  await emitAlert(run.container, {
    reason: "foreign_state",
    level: "warning",
    order_id: run.order.id,
    message: `the order carried ${foreign.join(", ")} that AgeCheck did not write; dropped, and the order is checked as if they were never there`,
    extra: { keys: foreign, trigger: run.trigger },
  })
  return true
}

/** Loads the order under its lock and runs `step` when the plugin guards it. */
async function runForOrder(
  container: Container,
  orderId: string,
  trigger: string,
  opts: AgeCheckRunOptions,
  step: (run: Run) => Promise<AgeCheckOutcome>
): Promise<AgeCheckOutcome> {
  const deps = opts.deps ?? agecheckDeps(container)
  const logger = container.resolve(ContainerRegistrationKeys.LOGGER)
  const outcome = await withLock(container, orderLockKey(orderId), opts.lockTimeoutSeconds ?? 15, async (): Promise<AgeCheckOutcome> => {
    const order = await loadOrder(container, orderId)
    if (!order) return "skipped"
    const requirement = evaluateRequirement(await orderSubject(container, order), deps.options, await deps.installedAt())
    if (!requirement.guarded) return "skipped"
    // A late webhook or re-send must not spend the clearance and record a sale that will not ship.
    if (order.status === "canceled") {
      logger.info(`agecheck: order ${orderId} is canceled; ${trigger} ignored`)
      return "skipped"
    }
    if (opts.verificationId && order.metadata?.[KEYS.verificationId] !== opts.verificationId) {
      logger.warn(`agecheck: ${trigger} names another verification than order ${orderId}'s; ignored`)
      return "skipped"
    }
    const run: Run = {
      container,
      deps,
      order,
      client: deps.client("fulfillment"),
      now: opts.now ?? (() => new Date()),
      logger,
      requireLivemode: !allowsTestRelease(deps.options),
      trigger,
    }
    try {
      // Without the dropped keys the order may not be guarded after all (an exempt channel, say).
      if (await forgetForeignState(run)) {
        const after = evaluateRequirement(await orderSubject(container, order), deps.options, await deps.installedAt())
        if (!after.guarded) return "skipped"
      }
      return await step(run)
    } catch (err) {
      await recordReleaseError(run, err)
      throw err
    }
  })
  if (outcome !== "skipped") logger.info(`agecheck: order ${orderId} ${outcome} (${trigger})`)
  return outcome
}

/**
 * The full run: held stamp, bind, attach, link, clearance. runForOrder has dropped foreign state, so
 * a "cleared" here is one this plugin recorded (bound, with agecheck_cleared_at).
 */
async function processLocked(run: Run, opts: { freshKey?: boolean } = {}): Promise<AgeCheckOutcome> {
  if (meta(run)[KEYS.status] === "cleared") return releaseLocked(run)
  // An order that reached here without the cart's stamp (after-payment, staff order, a host that
  // never wired validate) is held first, so an external OMS never reads it as shippable.
  if (!present(meta(run)[KEYS.status])) await setStatus(run, "held")
  const bound = await bindLocked(run)
  if (bound.outcome) return bound.outcome
  const attached = await attachLocked(run)
  if (attached) return attached
  if (meta(run)[KEYS.boundBy] === "order") await sendLinkLocked(run, bound.verification)
  return releaseLocked(run, opts)
}

/**
 * The order.placed, webhook and sweep step. Rethrows transient AgeCheck errors so the caller
 * retries (503 to the engine, an event-bus re-run, the next sweep).
 */
export async function attachAndRelease(container: Container, orderId: string, trigger: string, opts: AgeCheckRunOptions = {}): Promise<AgeCheckOutcome> {
  return runForOrder(container, orderId, trigger, opts, (run) => processLocked(run))
}

/** The webhook's step: like attachAndRelease, for the verification the event names. */
export async function releaseIfCleared(container: Container, orderId: string, trigger: string, opts: AgeCheckRunOptions = {}): Promise<AgeCheckOutcome> {
  return runForOrder(container, orderId, trigger, opts, (run) => processLocked(run))
}

/** already_shipped: an untracked order that shipped in full before anything checked it (lib/summary.ts). */
export type AgeCheckRetryRefusal = "not_guarded" | "order_canceled" | "cleared" | "not_retryable" | "already_shipped"

/**
 * Why an admin may not retry this order's clearance: only one held for review retries (or one the
 * plugin guards but never processed), never a canceled one, since a CLEARED answer spends its
 * clearance and records a sale that will not ship.
 */
export function retryStateRefusal(order: Pick<AgeCheckOrder, "status" | "metadata">): AgeCheckRetryRefusal | null {
  if (order.status === "canceled") return "order_canceled"
  const m = order.metadata ?? {}
  const status = m[KEYS.status]
  const reason = m[KEYS.reason]
  // A bare "cleared" AgeCheck never recorded is foreign: the retry run drops it and asks AgeCheck.
  if (status === "cleared") return isAgeCheckCleared(m) ? "cleared" : null
  if (!present(status)) return null
  const parked =
    isReviewReason(reason) || reason === "replayed" || reason === "release_error" || reason === TEST_MODE_REASON || present(m[KEYS.sweepExpiredAt])
  if ((status === "held" || status === "pending") && parked) return null
  const deniedRetryable = ["clearance_rejected", "ship_to_mismatch", "verification_not_found", TEST_MODE_REASON]
  if (status === "denied" && deniedRetryable.includes(reason as string)) return null
  return "not_retryable"
}

/**
 * An admin's retry of an order parked for review, re-checked under the lock: bind, attach, then
 * GetClearance under a fresh key. Only a CLEARED or replayed answer clears it.
 */
export async function retryClearance(container: Container, orderId: string, trigger: string, opts: AgeCheckRunOptions = {}): Promise<AgeCheckOutcome> {
  return runForOrder(container, orderId, trigger, opts, async (run) => {
    const refusal = retryStateRefusal(run.order)
    if (refusal === "cleared") return "already_cleared"
    if (refusal) return "refused"
    // A denied ship_to_mismatch spent nothing: back to held, then ask again.
    if (meta(run)[KEYS.status] === "denied") await setStatus(run, "held", { [KEYS.reason]: "" })
    return processLocked(run, { freshKey: true })
  })
}

/** AgeCheck's alert that the order has waited too long: recorded once, and a warning. */
export async function markHoldStale(
  container: Container,
  orderId: string,
  trigger: string,
  opts: AgeCheckRunOptions & { pendingHours?: number } = {}
): Promise<AgeCheckOutcome> {
  return runForOrder(container, orderId, trigger, opts, async (run) => {
    if (meta(run)[KEYS.status] === "cleared") return "already_cleared"
    if (present(meta(run)[KEYS.holdStaleAt])) return "held"
    await write(run, { [KEYS.holdStaleAt]: run.now().toISOString() })
    await emitAlert(run.container, {
      reason: "hold_stale",
      level: "warning",
      order_id: run.order.id,
      message: "order still awaiting age verification",
      extra: { pending_hours: opts.pendingHours },
    })
    return "held"
  })
}

/** Records that AgeCheck acknowledged the order's ReportShipment, under the order's lock. */
export async function markShipmentReported(container: Container, orderId: string, at: Date, extra: Record<string, unknown> = {}): Promise<void> {
  await withLock(container, orderLockKey(orderId), 15, async () => {
    const order = await loadOrder(container, orderId)
    if (order) await writeOrderMetadata(container, order, { ...extra, [KEYS.shipmentReportedAt]: at.toISOString() })
  })
}

/**
 * The release sweep's last word on an order still held or pending past its lookback: it stops
 * asking, so one alert per order (stamped once, under the order's lock) hands it to a person.
 */
export async function markSweepExpired(container: Container, orderId: string, at: Date, lookbackDays: number): Promise<boolean> {
  return withLock(container, orderLockKey(orderId), 15, async () => {
    const order = await loadOrder(container, orderId)
    if (!order || order.status === "canceled") return false
    const m = order.metadata ?? {}
    const status = m[KEYS.status]
    if ((status !== "held" && status !== "pending") || present(m[KEYS.sweepExpiredAt])) return false
    await emitAlert(container, {
      reason: "sweep_expired",
      level: "error",
      order_id: orderId,
      verification_id: present(m[KEYS.verificationId]) ? (m[KEYS.verificationId] as string) : undefined,
      message: `order still ${status} after ${lookbackDays} days; the release sweep stops asking, so resolve it by hand`,
      extra: { status, reason: m[KEYS.reason] ?? null },
    })
    await writeOrderMetadata(container, order, { [KEYS.sweepExpiredAt]: at.toISOString() })
    return true
  })
}

export { isLockTimeout as isOrderLockTimeout, writeOrderMetadata }

/** Tests only. */
export function resetNotWiredAlert(): void {
  notWiredAlerted = false
}
