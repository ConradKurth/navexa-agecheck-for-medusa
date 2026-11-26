// Emailed verification links for held orders (port of the Woo plugin's Links.php + EngineLinkSender,
// engine E8c). Only an order-bound verification (bound_by "order": REQUIRED name check with the
// billing name, and the billing email) is emailed: a link lasts 7 days and can be forwarded, so the
// ID must match the billing name. A release run asks once per verification while it waits on the
// shopper; staff can resend from the admin. The idempotency key (vl:{vid}:{random}) is stored on the
// order before the call and reused until an answer is recorded, so a retry after a lost answer
// replays it and emails nobody twice. Store-wide refusals (links off for the deployment, no display
// name, an engine without the RPC) are remembered for an hour so other orders do not ask again.
import { randomBytes } from "crypto"
import { AgeCheckError, type AgeCheckClient } from "./client"
import type { AgeCheckDeps } from "./deps"
import { emitAlert } from "./events"
import type { AgeCheckOrder } from "./load"
import { orderReturnUrlFor } from "./options"
import { writeOrderMetadata } from "./order-metadata"
import { HOSTED_STATUSES, KEYS, type Verification } from "./types"

type Container = { resolve: (key: string) => any }

export type LinkState =
  | "sent"
  | "not_queued"
  | "links_off"
  | "no_display_name"
  | "unavailable"
  | "disabled"
  | "no_email"
  | "not_allowed"
  | "refused"
  | "not_eligible"

/** Not a state: the verification's send budget (5 in 24 hours) is used up. */
export const LINK_LIMITED = "limited"

/** States about the whole store, remembered for BLOCK_TTL_MS. */
export const BLOCKING_STATES: ReadonlySet<string> = new Set(["links_off", "no_display_name", "unavailable"])
/**
 * Store-wide states in which AgeCheck emails nobody: a staff resend would only get the same answer,
 * and the release runs ask again on their own once the hour's block lapses (the admin hides Resend).
 */
export const NOT_SENDING_STATES: ReadonlySet<string> = new Set(["links_off", "unavailable"])
/** States after which a release run never asks again for that verification (staff may still resend). */
export const FINAL_STATES: ReadonlySet<string> = new Set(["sent", "not_queued", "no_email", "not_allowed", "refused", "not_eligible"])
export const BLOCK_TTL_MS = 60 * 60 * 1000
export const LINK_BLOCK_SETTING = "link_block"

export type LinkResult = { state: LinkState | typeof LINK_LIMITED; linkId?: string; expiresAt?: string }

/** The link state a SendVerificationLink refusal means, or null for an error to rethrow (port of EngineLinkSender::refusal). */
export function linkRefusal(err: unknown): LinkState | typeof LINK_LIMITED | null {
  if (!(err instanceof AgeCheckError) || !err.rpc) return null
  const message = (err.serverMessage || "").toLowerCase()
  switch (err.code) {
    case "unimplemented":
      return "unavailable"
    case "failed_precondition":
      if (message.includes("links are not enabled")) return "links_off"
      if (message.includes("display name")) return "no_display_name"
      if (message.includes("no email")) return "no_email"
      if (message.includes("waiting on the shopper")) return "not_allowed"
      return "refused"
    case "resource_exhausted":
      return message.includes("verification links sent") ? LINK_LIMITED : null
    case "invalid_argument":
    case "not_found":
      return "refused"
    default:
      return null
  }
}

/** Calls SendVerificationLink and reads the answer; rethrows a retryable or unexpected failure. */
export async function sendLink(client: AgeCheckClient, verificationId: string, idempotencyKey: string, returnUrl?: string): Promise<LinkResult> {
  try {
    const ans = await client.sendVerificationLink({ idempotencyKey, verificationId, ...(returnUrl ? { returnUrl } : {}) })
    return { state: ans.emailQueued ? "sent" : "not_queued", linkId: ans.linkId, expiresAt: ans.expiresAt }
  } catch (err) {
    const state = linkRefusal(err)
    if (!state) throw err
    return { state }
  }
}

type LinkRun = {
  container: Container
  deps: AgeCheckDeps
  order: AgeCheckOrder
  client: AgeCheckClient | null
  now: () => Date
}

/**
 * The return URL signed into an order's hosted links: orderReturnUrl with the order id, sent only
 * when GetIntegrationInfo says returnUrl's origin is allowed (the engine refuses any other) or the
 * merchant pointed it at another origin on purpose.
 */
export async function allowedOrderReturnUrl(deps: AgeCheckDeps, orderId: string): Promise<string | undefined> {
  const url = orderReturnUrlFor(deps.options, orderId)
  if (!url || !deps.options.returnUrl) return url || undefined
  if (new URL(url).origin !== new URL(deps.options.returnUrl).origin) return url
  const info = await deps.integrationInfo("fulfillment")
  return info?.originAllowed ? url : undefined
}

const linkKey = (vid: string) => `vl:${vid}:${randomBytes(8).toString("hex")}`

/** The store-wide refusal that still stands, or "". A display name set since lifts no_display_name. */
export async function storeBlock(deps: AgeCheckDeps, now = Date.now()): Promise<string> {
  let raw: string | null = null
  try {
    raw = await deps.settings.get(LINK_BLOCK_SETTING)
  } catch {
    return ""
  }
  if (!raw) return ""
  const [reason, at] = raw.split("@")
  const when = Number(at)
  if (!BLOCKING_STATES.has(reason) || !Number.isFinite(when) || now - when >= BLOCK_TTL_MS || when > now) return ""
  if (reason === "no_display_name") {
    const info = await deps.integrationInfo("fulfillment")
    if (info?.displayName.trim()) return ""
  }
  return reason
}

async function record(run: LinkRun, vid: string, result: LinkResult): Promise<void> {
  const patch: Record<string, unknown> = { [KEYS.linkState]: result.state, [KEYS.linkKey]: "" }
  if (result.state === "sent" || result.state === "not_queued") {
    patch[KEYS.linkId] = result.linkId ?? ""
    patch[KEYS.linkExpiresAt] = result.expiresAt ?? ""
    patch[KEYS.linkSentAt] = run.now().toISOString()
  }
  await writeOrderMetadata(run.container, run.order, patch)
  if (BLOCKING_STATES.has(result.state)) {
    try {
      await run.deps.settings.set(LINK_BLOCK_SETTING, `${result.state}@${Date.now()}`)
    } catch {
      // Unremembered: the next order asks again.
    }
    await emitAlert(run.container, {
      reason: "links_blocked",
      level: "warning",
      order_id: run.order.id,
      verification_id: vid,
      code: result.state,
      message:
        result.state === "no_display_name"
          ? "AgeCheck sends no verification email until the store's display name is set in the AgeCheck dashboard"
          : "AgeCheck is not sending verification emails for this store; held orders wait for the shopper to verify from the order page",
    })
  }
}

/**
 * A release run's ask (the caller holds the order's lock): once per verification, unless a
 * store-wide refusal stands. `known` is the verification as the caller just read or created it.
 */
export async function sendLinkLocked(run: LinkRun, known?: Verification): Promise<string> {
  const m = run.order.metadata ?? {}
  const vid = m[KEYS.verificationId]
  if (typeof vid !== "string" || !vid) return ""
  const current = typeof m[KEYS.linkState] === "string" ? (m[KEYS.linkState] as string) : ""
  if (FINAL_STATES.has(current)) return current
  if (!run.deps.options.emailLinks) {
    if (current !== "disabled") await writeOrderMetadata(run.container, run.order, { [KEYS.linkState]: "disabled" })
    return "disabled"
  }
  const blocked = await storeBlock(run.deps)
  if (blocked) {
    if (current !== blocked) await writeOrderMetadata(run.container, run.order, { [KEYS.linkState]: blocked })
    return blocked
  }
  if (!run.client) return ""
  const v = known && known.id === vid ? known : await run.client.getVerification(vid)
  if (!HOSTED_STATUSES.has(v.status)) return current
  const stored = m[KEYS.linkKey]
  const key = typeof stored === "string" && stored ? stored : linkKey(vid)
  if (key !== stored) await writeOrderMetadata(run.container, run.order, { [KEYS.linkKey]: key })
  const result = await sendLink(run.client, vid, key, await allowedOrderReturnUrl(run.deps, run.order.id))
  if (result.state === LINK_LIMITED) {
    // Staff resends used the budget up: the shopper has been emailed.
    await writeOrderMetadata(run.container, run.order, { [KEYS.linkState]: "sent", [KEYS.linkKey]: "" })
    return "sent"
  }
  await record(run, vid, result)
  return result.state
}

/** Whether staff may have AgeCheck email the order's shopper a (new) link. */
export function canResend(order: Pick<AgeCheckOrder, "status" | "metadata">): boolean {
  const m = order.metadata ?? {}
  return (
    order.status !== "canceled" &&
    (m[KEYS.status] === "held" || m[KEYS.status] === "pending") &&
    typeof m[KEYS.verificationId] === "string" &&
    !!m[KEYS.verificationId] &&
    m[KEYS.boundBy] === "order"
  )
}

/** Staff's resend: a new link whatever was recorded before (the earlier link stops working). Caller holds the lock. */
export async function resendLinkLocked(run: LinkRun): Promise<LinkResult["state"]> {
  const vid = run.order.metadata?.[KEYS.verificationId] as string
  if (!run.client) throw new AgeCheckError("unavailable", "agecheck fulfilment key is not configured")
  const result = await sendLink(run.client, vid, linkKey(vid), await allowedOrderReturnUrl(run.deps, run.order.id))
  if (result.state === LINK_LIMITED) return LINK_LIMITED
  await record(run, vid, result)
  return result.state
}
