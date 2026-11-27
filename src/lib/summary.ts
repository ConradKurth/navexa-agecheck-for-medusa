// The admin's read of an order's AgeCheck state (port of Zavro summary.ts, shadow track removed):
// ids, statuses, reasons and timestamps only; never the clearance or link key.
import { NOT_SENDING_STATES } from "./links"
import type { ResolvedOptions } from "./options"
import { isAgeCheckCleared } from "./order-metadata"
import { retryStateRefusal, type AgeCheckRetryRefusal } from "./release"
import type { Requirement } from "./requirement"
import { KEYS } from "./types"

export type AgeCheckSummary = {
  mode: ResolvedOptions["mode"]
  /** Whether the plugin guards this order (exempt orders ship without AgeCheck). */
  guarded: boolean
  exempt_reason: string | null
  status: string | null
  reason: string | null
  verification_id: string | null
  bound_by: string | null
  attached_at: string | null
  cleared_at: string | null
  replayed_at: string | null
  hold_stale_at: string | null
  sweep_expired_at: string | null
  shipped_uncleared_at: string | null
  denial: string | null
  /**
   * can_resend: staff may have AgeCheck email a new link. asks_again: AgeCheck is not sending emails
   * for the store yet (NOT_SENDING_STATES) and the plugin still re-checks the order, so it asks again
   * on its own; Resend is then hidden (it would only get the same answer).
   */
  link: { state: string | null; expires_at: string | null; sent_at: string | null; can_resend: boolean; asks_again: boolean }
  retry: { allowed: boolean; refusal: AgeCheckRetryRefusal | null }
  /**
   * 0.1.1. A guarded order with no AgeCheck state (no agecheck_status, no verification): placed while
   * the mode was "off", or before the plugin's run reached it (created around the order.placed run).
   * Nothing re-checks it, so it stays held until staff press Retry clearance or make an override in
   * the AgeCheck dashboard; the release sweep alerts once (untracked_order). Never exempt. False for
   * an order that shipped in full (shipped_untracked); a partly shipped one is untracked.
   */
  untracked: boolean
  /**
   * 0.1.1. A guarded order with no AgeCheck state that shipped in full before anything checked it
   * (fulfilled and shipped while checks were off): nothing is left for the hold to stop. Retry
   * clearance is refused (already_shipped), since a check now would email the shopper of a shipped
   * order and report the shipment to AgeCheck as uncleared, and the release sweep does not alert it.
   */
  shipped_untracked: boolean
}

const str = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null)

export function agecheckSummary(
  order: { status?: string | null; metadata?: Record<string, unknown> | null },
  requirement: Requirement,
  options: Pick<ResolvedOptions, "mode">,
  canResend: boolean,
  /** Whether the order shipped in full (lib/load.ts shippedInFull); read for an untracked order only. */
  shippedInFull = false
): AgeCheckSummary | null {
  const m = order.metadata ?? {}
  const touched = Object.keys(m).some((k) => k.startsWith("agecheck_"))
  if (!requirement.guarded && !touched) return null
  const untracked = requirement.guarded && !requirement.tracked && order.status !== "canceled"
  const shippedUntracked = untracked && shippedInFull
  const refusal = !requirement.guarded ? "not_guarded" : shippedUntracked ? "already_shipped" : retryStateRefusal(order)
  const status = str(m[KEYS.status])
  const linkState = str(m[KEYS.linkState])
  const asksAgain = canResend && linkState !== null && NOT_SENDING_STATES.has(linkState) && !str(m[KEYS.sweepExpiredAt])
  return {
    mode: options.mode,
    guarded: requirement.guarded,
    exempt_reason: requirement.guarded ? null : requirement.reason,
    // As the fulfilment block reads it: a bare "cleared" AgeCheck never recorded is held.
    status: status === "cleared" && requirement.guarded && !isAgeCheckCleared(m) ? "held" : (status ?? (requirement.guarded ? "held" : null)),
    reason: str(m[KEYS.reason]),
    verification_id: str(m[KEYS.verificationId]),
    bound_by: str(m[KEYS.boundBy]),
    attached_at: str(m[KEYS.attachedAt]),
    cleared_at: str(m[KEYS.clearedAt]),
    replayed_at: str(m[KEYS.replayedAt]),
    hold_stale_at: str(m[KEYS.holdStaleAt]),
    sweep_expired_at: str(m[KEYS.sweepExpiredAt]),
    shipped_uncleared_at: str(m[KEYS.shippedUnclearedAt]),
    denial: str(m[KEYS.denial]),
    link: {
      state: linkState,
      expires_at: str(m[KEYS.linkExpiresAt]),
      sent_at: str(m[KEYS.linkSentAt]),
      can_resend: canResend && !asksAgain,
      asks_again: asksAgain,
    },
    retry: { allowed: refusal === null, refusal },
    untracked: untracked && !shippedUntracked,
    shipped_untracked: shippedUntracked,
  }
}

/**
 * A staff-created order AgeCheck never checks because the merchant set staffOrders "exempt": the
 * admin widget shows a warning on it, never a block.
 */
export function unverifiedStaffOrder(
  order: { status?: string | null; metadata?: Record<string, unknown> | null; cart?: { id?: string | null } | null },
  requirement: Requirement
): boolean {
  if (order.cart?.id || order.status === "canceled") return false
  return !requirement.guarded && requirement.reason === "staff_order_exempt"
}
