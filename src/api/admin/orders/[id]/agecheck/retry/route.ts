import type { AuthenticatedMedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { adminOrderView } from "../../../../../../lib/admin-order"
import { AgeCheckError } from "../../../../../../lib/client"
import { agecheckDeps } from "../../../../../../lib/deps"
import { loadOrder } from "../../../../../../lib/load"
import { orderLockKey, withLock } from "../../../../../../lib/lock"
import { writeOrderMetadata } from "../../../../../../lib/order-metadata"
import { isAgeCheckRefusal, isOrderLockTimeout, retryClearance, type AgeCheckOutcome, type AgeCheckRetryRefusal } from "../../../../../../lib/release"
import { KEYS } from "../../../../../../lib/types"

const REFUSED: Record<AgeCheckRetryRefusal, string> = {
  not_guarded: "AgeCheck does not guard this order.",
  order_canceled: "The order is canceled, so AgeCheck is not asked about it.",
  cleared: "AgeCheck has already cleared this order.",
  not_retryable:
    "Only an order held for review, or denied as clearance_rejected, ship_to_mismatch, verification_not_found or test_mode_clearance, can be retried.",
  already_shipped:
    "Every item of this order shipped before AgeCheck checked it (while checks were off), so there is nothing left to hold. A check now would email the shopper and report the shipment to AgeCheck as uncleared.",
}

/** retryClearance's outcomes that mean it did not ask AgeCheck, and the refusal to fall back on. */
const RACED: Partial<Record<AgeCheckOutcome, AgeCheckRetryRefusal>> = {
  already_cleared: "cleared",
  refused: "not_retryable",
  skipped: "not_guarded",
}

// POST /admin/orders/:id/agecheck/retry — bind, attach and ask AgeCheck again, under a fresh clearance key, for
// an order held for review. Only AgeCheck's answer can clear it (an override is made in the Navexa
// AgeCheck dashboard, member-only and audit-logged). Auth: admin
export async function POST(req: AuthenticatedMedusaRequest, res: MedusaResponse): Promise<void> {
  const deps = agecheckDeps(req.scope)
  const before = await adminOrderView(req.scope, deps, req.params.id)
  if (!before?.summary) {
    res.status(404).json({ code: "no_agecheck", message: "AgeCheck does not guard this order." })
    return
  }
  if (before.summary.retry.refusal) {
    const refusal = before.summary.retry.refusal
    res.status(409).json({ code: refusal, message: REFUSED[refusal], agecheck: before.summary })
    return
  }
  const logger = req.scope.resolve(ContainerRegistrationKeys.LOGGER)
  let outcome: AgeCheckOutcome
  try {
    outcome = await retryClearance(req.scope, before.order.id, "admin", { deps })
  } catch (err) {
    const busy = isOrderLockTimeout(err)
    if (!(err instanceof AgeCheckError) && !busy) throw err
    const code = err instanceof AgeCheckError ? err.code : "lock_timeout"
    logger.warn(`agecheck: admin retry for order ${before.order.id} failed: ${code}`)
    res.status(503).json(
      busy
        ? { code: "order_busy", message: "AgeCheck is already checking this order. Try again in a minute." }
        : isAgeCheckRefusal(err)
          ? { code: "agecheck_refused", message: `AgeCheck refused the request (${code}). Check the fulfilment API key and its scopes, then retry.` }
          : { code: "agecheck_unavailable", message: "AgeCheck did not answer. Try again in a minute." }
    )
    return
  }
  // Audit: who asked AgeCheck again, and when. Ids and times only; a failed write never fails the retry.
  const actor = req.auth_context?.actor_id ?? "unknown"
  if (!RACED[outcome]) {
    try {
      await withLock(req.scope, orderLockKey(before.order.id), 15, async () => {
        const fresh = await loadOrder(req.scope, before.order.id)
        if (fresh) await writeOrderMetadata(req.scope, fresh, { [KEYS.retriedBy]: actor, [KEYS.retriedAt]: new Date().toISOString() })
      })
    } catch {
      logger.warn(`agecheck: admin retry audit for order ${before.order.id} not recorded`)
    }
  }
  logger.info(`agecheck: admin retry for order ${before.order.id} by ${actor}: ${outcome}`)
  const after = await adminOrderView(req.scope, deps, before.order.id)
  const raced = RACED[outcome]
  if (raced) {
    const code = after?.summary?.retry.refusal ?? raced
    res.status(409).json({ code, message: REFUSED[code], agecheck: after?.summary ?? null })
    return
  }
  res.json({ outcome, agecheck: after?.summary ?? null })
}
