import type { SubscriberArgs, SubscriberConfig } from "@medusajs/framework"
import { attachAndRelease } from "../lib/release"

// Binds a placed order to its AgeCheck verification (the checkout pass, or an order-bound check with
// an emailed link) and releases it if already cleared. Rethrows transient AgeCheck errors so a bus
// with retries (event-bus-redis attempts > 1) re-runs it; the release sweep is the backstop either way.
export default async function agecheckOrderPlacedHandler({ event: { data }, container }: SubscriberArgs<{ id: string }>) {
  if (!data?.id) return
  await attachAndRelease(container, data.id, "placed")
}

export const config: SubscriberConfig = {
  event: "order.placed",
  context: { subscriberId: "navexa-agecheck-order-placed" },
}
