// The plugin's options (medusa-config.ts `plugins: [{ resolve, options }]`), validated at boot by the
// module's loader so a bad config fails before the first checkout.
import { z } from "@medusajs/framework/zod"

export type ExemptMetadataRule = { key: string; equals: string } | { key: string; present: true }

export type RateLimitName =
  | "startPerCart"
  | "startPerIp"
  | "startPerStore"
  | "refreshPerCart"
  | "refreshPerIp"
  | "orderStartPerOrder"
  | "orderStartPerIp"

export type AgeCheckPluginOptions = {
  /** Engine base URL. Default "https://verify.navexa.co". */
  apiUrl?: string
  /** Start key: agecheck:verify only. Shopper-triggered calls (start, refresh, order "Verify now"). */
  startApiKey?: string
  /**
   * Fulfilment key: agecheck:verify + agecheck:clearance. Checkout re-read, AttachOrder, order-bound
   * create, links, GetClearance, ReportShipment. Must differ from startApiKey.
   */
  fulfillmentApiKey?: string
  /** Endpoint secret of the AgeCheck webhook subscription. Without it the webhook answers 503 and the sweep alone releases. */
  webhookSecret?: string
  /**
   * "pre-payment" (default): the cart cannot complete until the shopper passed.
   * "after-payment": orders are accepted and held; the shopper gets an emailed link.
   * "off": new carts are not guarded; orders already held keep being processed.
   */
  mode?: "pre-payment" | "after-payment" | "off"
  /** Absolute https URL of the storefront checkout page (http only for localhost); its origin must be an AgeCheck allowed origin. Required unless mode is "off". */
  returnUrl?: string
  /** Where an emailed link's hosted page sends the shopper once decided; "{order_id}" is substituted. Default: returnUrl's origin + "/". */
  orderReturnUrl?: string
  /** Sales channels whose carts and orders are never checked. */
  exemptSalesChannelIds?: string[]
  /** Orders whose metadata matches any rule are never checked. */
  exemptMetadata?: ExemptMetadataRule[]
  /** Orders without a cart (staff-created, converted drafts, imports): "hold" (default) or "exempt". */
  staffOrders?: "hold" | "exempt"
  /** Skip carts and orders whose every shipping method is a pickup option. Default true. */
  exemptPickup?: boolean
  /**
   * What happens to an order whose shopper failed the check (GetClearance DENIED not_verified):
   * "cancel" (default) cancels it with Medusa's cancel-order workflow, which voids an authorized
   * payment and refunds a captured one; "hold" keeps it held for staff. A test-mode denial is never
   * canceled automatically.
   */
  deniedOrders?: "cancel" | "hold"
  /** Emit core order.updated on every agecheck_status change. Default false. */
  emitOrderUpdated?: boolean
  /** Also refuse POST /admin/payments/:id/capture for a held order. Default false. */
  holdCapture?: boolean
  /** Kill switch for SendVerificationLink. Default true (the engine still decides). */
  emailLinks?: boolean
  /** Request header holding the client IP behind a trusted proxy (e.g. "cf-connecting-ip"); default req.ip. */
  clientIpHeader?: string
  /** Per-hour limits. */
  rateLimits?: Partial<Record<RateLimitName, number>>
  /** Admit test-mode verifications at checkout when the keys are test keys. Default false. */
  allowTestKey?: boolean
  /** Release orders on a test-mode CLEARED. Default false; ignored when NODE_ENV is "production". */
  allowTestRelease?: boolean
  /** Per-call timeout (ms). Default 5000. */
  timeoutMs?: number
}

/** Brief platform ruling: 10 per cart/checkout, 20 per IP per hour, 2,000 per store per hour. */
export const DEFAULT_RATE_LIMITS: Record<RateLimitName, number> = {
  startPerCart: 10,
  startPerIp: 20,
  startPerStore: 2000,
  refreshPerCart: 60,
  refreshPerIp: 120,
  orderStartPerOrder: 10,
  orderStartPerIp: 30,
}

export type ResolvedOptions = Required<
  Omit<AgeCheckPluginOptions, "startApiKey" | "fulfillmentApiKey" | "webhookSecret" | "returnUrl" | "clientIpHeader" | "rateLimits">
> & {
  startApiKey: string
  fulfillmentApiKey: string
  webhookSecret: string
  returnUrl: string
  clientIpHeader: string
  rateLimits: Record<RateLimitName, number>
}

const isLocalHost = (host: string) => host === "localhost" || host === "127.0.0.1" || host === "[::1]"

/** An absolute https URL (http only for localhost), as AgeCheck accepts a return URL. */
export function returnUrlProblem(value: string): string | null {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return "must be an absolute URL"
  }
  if (url.protocol === "https:") return null
  if (url.protocol === "http:" && isLocalHost(url.hostname)) return null
  return "must be https (http only for localhost)"
}

const trimmed = z
  .string()
  .transform((s) => s.trim())
  .optional()

const ruleSchema = z.union([
  z.object({ key: z.string().min(1), equals: z.string() }).strict(),
  z.object({ key: z.string().min(1), present: z.literal(true) }).strict(),
])

const schema = z
  .object({
    apiUrl: trimmed,
    startApiKey: trimmed,
    fulfillmentApiKey: trimmed,
    webhookSecret: trimmed,
    mode: z.enum(["pre-payment", "after-payment", "off"]).optional(),
    returnUrl: trimmed,
    orderReturnUrl: trimmed,
    exemptSalesChannelIds: z.array(z.string().min(1)).optional(),
    exemptMetadata: z.array(ruleSchema).optional(),
    staffOrders: z.enum(["hold", "exempt"]).optional(),
    exemptPickup: z.boolean().optional(),
    deniedOrders: z.enum(["cancel", "hold"]).optional(),
    emitOrderUpdated: z.boolean().optional(),
    holdCapture: z.boolean().optional(),
    emailLinks: z.boolean().optional(),
    clientIpHeader: trimmed,
    rateLimits: z
      .object({
        startPerCart: z.number().int().positive().optional(),
        startPerIp: z.number().int().positive().optional(),
        startPerStore: z.number().int().positive().optional(),
        refreshPerCart: z.number().int().positive().optional(),
        refreshPerIp: z.number().int().positive().optional(),
        orderStartPerOrder: z.number().int().positive().optional(),
        orderStartPerIp: z.number().int().positive().optional(),
      })
      .strict()
      .optional(),
    allowTestKey: z.boolean().optional(),
    allowTestRelease: z.boolean().optional(),
    timeoutMs: z.number().int().min(500).max(60000).optional(),
  })
  // Medusa passes plugin options to every module of the plugin; unknown keys are tolerated so a
  // host's own option (or a later version's) does not stop the boot.
  .passthrough()

export class AgeCheckOptionsError extends Error {
  constructor(problems: string[]) {
    super(`@navexa/agecheck-medusa: invalid plugin options:\n  - ${problems.join("\n  - ")}`)
    this.name = "AgeCheckOptionsError"
  }
}

/** Validates and fills in the options; throws AgeCheckOptionsError listing every problem. */
export function resolveOptions(input: unknown): ResolvedOptions {
  const parsed = schema.safeParse(input ?? {})
  if (!parsed.success) {
    throw new AgeCheckOptionsError(parsed.error.issues.map((i) => `${i.path.join(".") || "options"}: ${i.message}`))
  }
  const o = parsed.data
  const problems: string[] = []
  const mode = o.mode ?? "pre-payment"
  const apiUrl = (o.apiUrl || "https://verify.navexa.co").replace(/\/+$/, "")
  const startApiKey = o.startApiKey ?? ""
  const fulfillmentApiKey = o.fulfillmentApiKey ?? ""
  const returnUrl = o.returnUrl ?? ""

  const apiProblem = returnUrlProblem(apiUrl)
  // The engine may sit inside the cluster (Zavro: http://agecheck.tax.svc.cluster.local): any http(s) URL.
  if (apiProblem && !/^https?:\/\/[^/]+/i.test(apiUrl)) problems.push(`apiUrl: ${apiProblem}`)
  if (mode !== "off") {
    if (!startApiKey) problems.push("startApiKey: required (an AgeCheck API key with the agecheck:verify scope only)")
    if (!fulfillmentApiKey) problems.push("fulfillmentApiKey: required (an AgeCheck API key with agecheck:verify and agecheck:clearance)")
    if (!returnUrl) problems.push("returnUrl: required (the storefront checkout URL; its origin must be an AgeCheck allowed origin)")
  }
  if (startApiKey && fulfillmentApiKey && startApiKey === fulfillmentApiKey) {
    problems.push("startApiKey and fulfillmentApiKey must be two different keys (shopper calls must not spend the release budget)")
  }
  for (const [name, key] of [
    ["startApiKey", startApiKey],
    ["fulfillmentApiKey", fulfillmentApiKey],
  ] as const) {
    if (key && !/^txk_[A-Za-z0-9_-]{8,}$/.test(key)) problems.push(`${name}: not an AgeCheck API key (txk_...)`)
  }
  if (returnUrl) {
    const p = returnUrlProblem(returnUrl)
    if (p) problems.push(`returnUrl: ${p}`)
  }
  let orderReturnUrl = o.orderReturnUrl ?? ""
  if (orderReturnUrl) {
    const p = returnUrlProblem(orderReturnUrl.replace(/\{order_id\}/g, "order"))
    if (p) problems.push(`orderReturnUrl: ${p}`)
  } else if (returnUrl && !returnUrlProblem(returnUrl)) {
    orderReturnUrl = `${new URL(returnUrl).origin}/`
  }
  if (problems.length) throw new AgeCheckOptionsError(problems)

  return {
    apiUrl,
    startApiKey,
    fulfillmentApiKey,
    webhookSecret: o.webhookSecret ?? "",
    mode,
    returnUrl,
    orderReturnUrl,
    exemptSalesChannelIds: o.exemptSalesChannelIds ?? [],
    exemptMetadata: (o.exemptMetadata ?? []) as ExemptMetadataRule[],
    staffOrders: o.staffOrders ?? "hold",
    exemptPickup: o.exemptPickup ?? true,
    deniedOrders: o.deniedOrders ?? "cancel",
    emitOrderUpdated: o.emitOrderUpdated ?? false,
    holdCapture: o.holdCapture ?? false,
    emailLinks: o.emailLinks ?? true,
    clientIpHeader: (o.clientIpHeader ?? "").toLowerCase(),
    rateLimits: { ...DEFAULT_RATE_LIMITS, ...(o.rateLimits ?? {}) },
    allowTestKey: o.allowTestKey ?? false,
    allowTestRelease: o.allowTestRelease ?? false,
    timeoutMs: o.timeoutMs ?? 5000,
  }
}

/** Whether a test-mode clearance may release an order: never in production. */
export function allowsTestRelease(options: Pick<ResolvedOptions, "allowTestRelease">, nodeEnv = process.env.NODE_ENV): boolean {
  return options.allowTestRelease && nodeEnv !== "production"
}

/** The emailed link's return URL for an order. */
export function orderReturnUrlFor(options: Pick<ResolvedOptions, "orderReturnUrl">, orderId: string): string {
  return options.orderReturnUrl ? options.orderReturnUrl.replace(/\{order_id\}/g, encodeURIComponent(orderId)) : ""
}
