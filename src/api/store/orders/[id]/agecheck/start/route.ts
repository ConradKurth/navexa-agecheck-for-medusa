import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { AgeCheckError } from "../../../../../../lib/client"
import { agecheckDeps } from "../../../../../../lib/deps"
import { allowedOrderReturnUrl } from "../../../../../../lib/links"
import { loadOrder, orderSubject } from "../../../../../../lib/load"
import { MESSAGES } from "../../../../../../lib/messages"
import { clientIp, hitAll } from "../../../../../../lib/rate-limit"
import { evaluateRequirement } from "../../../../../../lib/requirement"
import { KEYS } from "../../../../../../lib/types"

const UNAVAILABLE = "Age verification is temporarily unavailable. Please try again in a minute."

// POST /store/orders/:id/agecheck/start — "Verify now" on the order page: a fresh hosted link (30 minutes)
// for a held order whose verification waits on the shopper. Auth: publishable key; the order id is the
// capability, as for core GET /store/orders/:id (a host may add its own middleware on this path), and
// an order-bound verification requires the ID's family name to match the billing name.
export async function POST(req: MedusaRequest, res: MedusaResponse): Promise<void> {
  const deps = agecheckDeps(req.scope)
  const order = await loadOrder(req.scope, req.params.id)
  const verificationId = order?.metadata?.[KEYS.verificationId]
  const requirement = order ? evaluateRequirement(await orderSubject(req.scope, order), deps.options, await deps.installedAt()) : null
  if (!order || !requirement?.guarded || typeof verificationId !== "string" || !verificationId || order.status === "canceled") {
    res.status(404).json({ code: "no_age_verification", message: "This order has no age verification." })
    return
  }
  if (order.metadata?.[KEYS.status] === "cleared") {
    res.status(409).json({ code: "age_verified", message: "This order's age verification is complete." })
    return
  }
  const ip = clientIp(req as any, deps.options.clientIpHeader)
  const rate = await hitAll(req.scope, [
    [`order-start:order:${order.id}`, deps.options.rateLimits.orderStartPerOrder],
    [`order-start:ip:${ip}`, deps.options.rateLimits.orderStartPerIp],
  ])
  if (rate !== "ok") {
    res.status(429).json({ code: "rate_limited", message: rate === "limited" ? MESSAGES.rateLimited : UNAVAILABLE })
    return
  }
  const client = deps.client("start")
  if (!client) {
    res.status(503).json({ code: "age_verification_unavailable", message: UNAVAILABLE })
    return
  }
  try {
    const session = await client.createHostedSession(verificationId, await allowedOrderReturnUrl(deps, order.id))
    if (!session.hostedUrl) throw new AgeCheckError("internal", "agecheck CreateHostedSession: no link")
    res.json({ hosted_url: session.hostedUrl, expires_at: session.expiresAt ?? null })
  } catch (err) {
    const code = err instanceof AgeCheckError ? err.code : "unknown"
    // FAILED_PRECONDITION: the verification is not waiting on the shopper (passed, failed, or being checked).
    if (code === "failed_precondition") {
      res.status(409).json({ code: "age_verification_not_needed", message: "This order needs nothing from you right now." })
    } else if (code === "not_found") {
      res.status(404).json({ code: "no_age_verification", message: "This order has no age verification." })
    } else {
      res.status(503).json({ code: "age_verification_unavailable", message: UNAVAILABLE })
    }
  }
}
