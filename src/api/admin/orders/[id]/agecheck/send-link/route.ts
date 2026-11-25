import type { AuthenticatedMedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { adminOrderView } from "../../../../../../lib/admin-order"
import { AgeCheckError } from "../../../../../../lib/client"
import { agecheckDeps } from "../../../../../../lib/deps"
import { canResend, LINK_LIMITED, resendLinkLocked } from "../../../../../../lib/links"
import { loadOrder } from "../../../../../../lib/load"
import { isLockTimeout, orderLockKey, withLock } from "../../../../../../lib/lock"

// POST /admin/orders/:id/agecheck/send-link — have AgeCheck email the order's shopper a new verification link
// (the earlier one stops working). Only for an order-bound verification of a held order. Auth: admin
export async function POST(req: AuthenticatedMedusaRequest, res: MedusaResponse): Promise<void> {
  const deps = agecheckDeps(req.scope)
  const logger = req.scope.resolve(ContainerRegistrationKeys.LOGGER)
  let state: string
  try {
    state = await withLock(req.scope, orderLockKey(req.params.id), 10, async () => {
      const order = await loadOrder(req.scope, req.params.id)
      if (!order) return "not_found"
      if (!canResend(order)) return "ineligible"
      return resendLinkLocked({ container: req.scope, deps, order, client: deps.client("fulfillment"), now: () => new Date() })
    })
  } catch (err) {
    const code = err instanceof AgeCheckError ? err.code : isLockTimeout(err) ? "lock_timeout" : "error"
    if (!(err instanceof AgeCheckError) && !isLockTimeout(err)) throw err
    logger.warn(`agecheck: link resend for order ${req.params.id} failed: ${code}`)
    res.status(503).json({ code: "agecheck_unavailable", message: "AgeCheck did not answer. Try again in a minute." })
    return
  }
  if (state === "not_found") {
    res.status(404).json({ code: "not_found", message: "Order not found." })
    return
  }
  if (state === "ineligible") {
    res.status(409).json({
      code: "not_eligible",
      message: "Only a held order whose age check AgeCheck started after the order was placed can be emailed a link.",
    })
    return
  }
  if (state === LINK_LIMITED) {
    res.status(429).json({ code: "limited", message: "AgeCheck already sent 5 links for this check in the last 24 hours." })
    return
  }
  const view = await adminOrderView(req.scope, deps, req.params.id)
  logger.info(`agecheck: link resend for order ${req.params.id} by ${req.auth_context?.actor_id ?? "unknown"}: ${state}`)
  res.json({ state, agecheck: view?.summary ?? null })
}
