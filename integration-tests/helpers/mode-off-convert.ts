// `medusa exec` script for mode-off.spec: host code converting a draft order while mode is "off"
// (a quote-accept route, an admin extension, a script). It calls convertDraftOrderWorkflow itself,
// so no convert-to-order route runs and the plugin writes no mark; exec runs no subscribers, so no
// order.placed run either. The draft is AGECHECK_DRAFT_ORDER_ID.
import { convertDraftOrderWorkflow } from "@medusajs/medusa/core-flows"
import type { MedusaContainer } from "@medusajs/framework/types"

export default async function convertDraftWhileOff({ container }: { container: MedusaContainer }) {
  const id = process.env.AGECHECK_DRAFT_ORDER_ID
  if (!id) throw new Error("AGECHECK_DRAFT_ORDER_ID is not set")
  await convertDraftOrderWorkflow(container).run({ input: { id } })
}
