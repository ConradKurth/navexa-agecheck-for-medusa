import type { SubscriberArgs, SubscriberConfig } from "@medusajs/framework"
import { stampCart } from "../lib/cart-stamp"
import { agecheckDeps } from "../lib/deps"
import { cartSubject, loadCart } from "../lib/load"
import { evaluateRequirement } from "../lib/requirement"

// Keeps the cart's agecheck_status "held" stamp in step with the plugin's rules, so the order inherits
// it and an external OMS holds the order from its first sync. After-payment: every guarded cart is
// stamped. Pre-payment: the start route stamps; here a cart that stopped needing a check (pickup
// chosen) drops a stale stamp. Off: carts are left alone. The write goes through the cart module and
// is a no-op when the stamp is current, so it never loops.
export default async function agecheckCartStampHandler({ event: { data }, container }: SubscriberArgs<{ id: string }>) {
  if (!data?.id) return
  const deps = agecheckDeps(container)
  if (deps.options.mode === "off") return
  const cart = await loadCart(container, data.id)
  if (!cart || cart.completed_at) return
  const requirement = evaluateRequirement(await cartSubject(container, cart), deps.options, null)
  if (!requirement.guarded) await stampCart(container, cart.id, cart.metadata, false)
  else if (deps.options.mode === "after-payment") await stampCart(container, cart.id, cart.metadata, true)
}

export const config: SubscriberConfig = {
  event: ["cart.created", "cart.updated"],
  context: { subscriberId: "navexa-agecheck-cart-stamp" },
}
