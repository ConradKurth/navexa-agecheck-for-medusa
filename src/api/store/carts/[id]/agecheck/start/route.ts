import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { agecheckDeps } from "../../../../../../lib/deps"
import { clientIp } from "../../../../../../lib/rate-limit"
import { runStart } from "../../../../../../lib/start"

// POST /store/carts/:id/agecheck/start — create (or reuse) the cart's age check for its ship-to and answer
// {v, required, status, hosted_url?, message?, code?}. Auth: publishable key; a signed-in customer is
// read from the core store auth (customer_ref is sent only for the cart's own customer).
export async function POST(req: MedusaRequest, res: MedusaResponse): Promise<void> {
  const deps = agecheckDeps(req.scope)
  const auth = (req as { auth_context?: { actor_id?: string; actor_type?: string } }).auth_context
  const result = await runStart({
    container: req.scope,
    deps,
    cartId: req.params.id,
    action: "start",
    authCustomerId: auth?.actor_type === "customer" && auth.actor_id ? auth.actor_id : null,
    ip: clientIp(req as any, deps.options.clientIpHeader),
  })
  res.status(result.httpStatus).json(result.body)
}
