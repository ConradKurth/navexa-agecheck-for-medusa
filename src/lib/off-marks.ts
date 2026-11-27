// Orders placed while the plugin ran with mode "off" (0.1.1). Mode off never stamps a cart and never
// processes an order, so such an order carries no agecheck_* key. When the mode comes back on, the
// rules would hold it, and nothing would ever re-check it. The exemption is a mark per order,
// written only by a process that is itself in mode "off" when it places the order:
// - checkout: the completeCartWorkflow validate hook (agecheckValidateCompleteCart). It runs in the
//   placing process on every completion path (the storefront route, a payment webhook, a script),
//   before the order exists, so the mark is keyed by the cart. It counts only for the order that
//   completion creates (created at most CHECKOUT_MARK_WINDOW_MS after the mark, never before it).
// - a converted draft: the convert-to-order route, after it answered 2xx (a converted draft keeps
//   its id, so the mark is keyed by the order).
// A process in any other mode never writes a mark (the store refuses it too). At checkout it first
// records that it saw the cart (an on_seen:cart:<id> row, written before it decides, on refusal and
// admission alike, and only by a process whose mode is not "off"). A checkout mark never counts for
// a cart a process with checks on has seen: processes in different modes (a rolling restart, a
// stray off worker) can complete the same cart, and Medusa's default in-memory lock does not
// serialize completions across processes, so the mark cannot tell which completion placed the
// order. Such an order stays held (and alerted) instead, for good: each sighting rewrites the cart's
// on_seen row, and the release sweep deletes it only 30 days after the last one, deleting the cart's
// mark first, so a voided mark never counts again. The order.placed subscriber writes no mark:
// the worker that consumes the event is not always the process that placed the order. Marks and
// on_seen rows live in the plugin's own table (navexa_agecheck_setting), which no core route, no
// cart or order metadata and no import reaches; the generic setting writer refuses their prefixes.
// A missing mark (a crash, a host without the validate hook, an order created around every
// workflow) leaves the order guarded, as in 0.1.0. The release sweep then raises one agecheck.alert
// per such order, and the admin order panel asks staff to press Retry clearance.
import { randomUUID } from "crypto"
import type { AgeCheckDeps } from "./deps"

export type OffMarkSource = "checkout" | "draft_order"

export type OffMark = {
  v: 1
  mode: "off"
  /** The writing process's boot id: random per process start. Informational (support); no rule reads it. */
  boot_id: string
  /** When that process handled the order (ISO 8601, its own clock). */
  at: string
  source: OffMarkSource
  /** checkout marks: the cart the completion places the order from. */
  cart_id?: string
  /** draft_order marks: the converted order. */
  order_id?: string
}

/** What an on_seen:cart:<id> row holds: which process with checks on last saw the cart, and when. Only its presence counts. */
export type OnSeen = {
  v: 1
  mode: "pre-payment" | "after-payment"
  boot_id: string
  at: string
}

/**
 * The marks stored for an order and for the cart it was placed from, and the cart's on_seen row,
 * as read (validOffMark checks them).
 */
export type OffMarks = { order?: unknown; cart?: unknown; cartSeenOn?: unknown }

/** Keys of the mark rows in the plugin's settings table (the generic setting writer refuses the prefix). */
export const OFF_MARK_PREFIX = "placed_while_off:"
export const OFF_MARK_KEY = {
  order: (orderId: string) => `${OFF_MARK_PREFIX}order:${orderId}`,
  cart: (cartId: string) => `${OFF_MARK_PREFIX}cart:${cartId}`,
} as const

/** Keys of the rows a process with checks on writes for each cart it checks at completion. */
export const ON_SEEN_PREFIX = "on_seen:"
export const ON_SEEN_KEY = {
  cart: (cartId: string) => `${ON_SEEN_PREFIX}cart:${cartId}`,
} as const

/** Keys of the release sweep's record of the untracked orders it alerted (jobs.ts), one row per order. */
export const UNTRACKED_ALERTED_PREFIX = "untracked_alerted:"
export const UNTRACKED_ALERTED_KEY = (orderId: string) => `${UNTRACKED_ALERTED_PREFIX}${orderId}`

/**
 * Settings only the plugin's own stores write, each with who writes it. The generic setting writer
 * (deps.settings.set) refuses these prefixes in every mode.
 */
export const RESERVED_SETTING_PREFIXES: ReadonlyArray<readonly [prefix: string, writer: string]> = [
  [OFF_MARK_PREFIX, 'a process with mode "off"'],
  [ON_SEEN_PREFIX, 'a process with checks on (mode "pre-payment" or "after-payment")'],
  [UNTRACKED_ALERTED_PREFIX, "the release sweep"],
]

/** The error the generic setting writer throws for a reserved key, or null when the key is free. */
export function reservedSettingError(key: string): Error | null {
  const hit = RESERVED_SETTING_PREFIXES.find(([prefix]) => key.startsWith(prefix))
  return hit ? new Error(`agecheck: ${hit[0]}* settings are written only by ${hit[1]}`) : null
}

/** This process's boot id, carried by every mark and on_seen row it writes. */
export const BOOT_ID: string = randomUUID()

/**
 * A checkout mark counts only for an order created at most this long after it, and never for one
 * created before it: the validate hook runs a moment before the same completion creates the order,
 * and both times come from that process's clock (Medusa sets created_at in the process). A mark
 * outside the window is refused (the order stays guarded), never accepted.
 */
export const CHECKOUT_MARK_WINDOW_MS = 10 * 60e3

const SOURCES: ReadonlySet<unknown> = new Set<OffMarkSource>(["checkout", "draft_order"])
const present = (v: unknown): v is string => typeof v === "string" && v !== ""
const time = (v: unknown): number => (typeof v === "string" || v instanceof Date ? new Date(v).getTime() : Number.NaN)

export function newOffMark(source: OffMarkSource, ids: { cart_id?: string; order_id?: string }, now: Date = new Date()): OffMark {
  return { v: 1, mode: "off", boot_id: BOOT_ID, at: now.toISOString(), source, ...ids }
}

export function newOnSeen(mode: OnSeen["mode"], now: Date = new Date()): OnSeen {
  return { v: 1, mode, boot_id: BOOT_ID, at: now.toISOString() }
}

/** A stored value parsed as a mark, or null when it is not one. */
export function parseOffMark(raw: unknown): OffMark | null {
  let m = raw
  if (typeof m === "string") {
    try {
      m = JSON.parse(m)
    } catch {
      return null
    }
  }
  if (!m || typeof m !== "object" || Array.isArray(m)) return null
  const mark = m as Record<string, unknown>
  if (mark.v !== 1 || mark.mode !== "off" || !SOURCES.has(mark.source)) return null
  if (!present(mark.boot_id) || mark.boot_id.length > 200) return null
  if (Number.isNaN(time(mark.at))) return null
  return mark as unknown as OffMark
}

/**
 * Whether the marks show an off process placed this order: a draft_order mark naming the order, or
 * a checkout mark naming the order's cart, written at most CHECKOUT_MARK_WINDOW_MS before the
 * order's creation (never after it), for a cart no process with checks on has seen (any on_seen
 * row, whatever it holds, voids the cart's mark). Anything else, including a missing or malformed
 * mark, is no mark.
 */
export function validOffMark(
  marks: OffMarks | null | undefined,
  subject: { id?: string | null; cart_id?: string | null; created_at?: Date | string | null }
): boolean {
  if (!marks) return false
  const order = parseOffMark(marks.order)
  if (order && present(subject.id) && order.order_id === subject.id) return true
  const cart = parseOffMark(marks.cart)
  if (!cart || cart.source !== "checkout" || !present(subject.cart_id) || cart.cart_id !== subject.cart_id) return false
  if (marks.cartSeenOn !== undefined && marks.cartSeenOn !== null) return false
  const created = time(subject.created_at)
  const at = time(cart.at)
  if (Number.isNaN(created)) return false
  return created >= at && created <= at + CHECKOUT_MARK_WINDOW_MS
}

type Logger = { warn: (m: string) => void }

/**
 * The validate hook in mode off: marks the cart this completion places an order from. Never
 * throws: without the mark the order is only held later (and alerted), and mode off must not refuse
 * a checkout over the plugin's own table.
 */
export async function markCheckoutPlacedWhileOff(deps: AgeCheckDeps, cartId: string, logger: Logger, now?: Date): Promise<boolean> {
  if (deps.options.mode !== "off" || !deps.offMarks || !present(cartId)) return false
  try {
    await deps.offMarks.writeCart(cartId, newOffMark("checkout", { cart_id: cartId }, now))
    return true
  } catch (err) {
    logger.warn(`agecheck: could not record that cart ${cartId} completed while mode is off (${(err as Error)?.message ?? "error"}); its order will be held when the mode is back on`)
    return false
  }
}

/**
 * The validate hook in any other mode, before it decides: records that a process with checks on saw
 * the cart, so no off mark on it ever exempts an order (validOffMark). Throws on a store error.
 */
export async function recordCartSeenOn(deps: AgeCheckDeps, cartId: string, now?: Date): Promise<void> {
  const mode = deps.options.mode
  if (mode === "off" || !deps.offMarks || !present(cartId)) return
  await deps.offMarks.markCartSeenOn(cartId, newOnSeen(mode, now))
}

/** A draft this process converted in mode off (the convert-to-order route answered 2xx). */
export async function markDraftConversionPlacedWhileOff(deps: AgeCheckDeps, orderId: string, now?: Date): Promise<boolean> {
  if (deps.options.mode !== "off" || !deps.offMarks || !present(orderId)) return false
  await deps.offMarks.writeOrder(orderId, newOffMark("draft_order", { order_id: orderId }, now))
  return true
}
