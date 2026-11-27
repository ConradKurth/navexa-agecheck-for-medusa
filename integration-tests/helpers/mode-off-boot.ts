// `medusa exec` script for mode-off.spec: the first process of the store's boot with mode "off",
// as a one-off script runs (exec is server mode: no subscribers, no jobs, no HTTP). Seeds the store
// and places a checkout order through the core workflows; the app's own validate hook runs the
// plugin's check in this process, where mode "off" admits the cart (and records nothing). Writes the
// ids the spec needs to AGECHECK_BOOT_OUT as JSON.
import { writeFileSync } from "fs"
import {
  addShippingMethodToCartWorkflow,
  completeCartWorkflow,
  createCartWorkflow,
  createPaymentCollectionForCartWorkflow,
  createPaymentSessionsWorkflow,
} from "@medusajs/medusa/core-flows"
import type { MedusaContainer } from "@medusajs/framework/types"
import { ADDRESS, seedStore } from "./agecheck"

export default async function placeOrderWhileOff({ container }: { container: MedusaContainer }) {
  const out = process.env.AGECHECK_BOOT_OUT
  if (!out) throw new Error("AGECHECK_BOOT_OUT is not set")
  const store = await seedStore(container)
  const { result: cart } = await createCartWorkflow(container).run({
    input: {
      region_id: store.regionId,
      sales_channel_id: store.salesChannelId,
      email: "ada@example.com",
      items: [{ variant_id: store.variantId, quantity: 1 }],
      shipping_address: ADDRESS,
      billing_address: ADDRESS,
    } as any,
  })
  await addShippingMethodToCartWorkflow(container).run({ input: { cart_id: cart.id, options: [{ id: store.shippingOptionId }] } })
  const { result: collection } = await createPaymentCollectionForCartWorkflow(container).run({ input: { cart_id: cart.id } })
  await createPaymentSessionsWorkflow(container).run({ input: { payment_collection_id: (collection as any).id, provider_id: "pp_system_default" } })
  const { result: order } = await completeCartWorkflow(container).run({ input: { id: cart.id } })
  writeFileSync(out, JSON.stringify({ store, execCartId: cart.id, execOrderId: order.id }))
}
