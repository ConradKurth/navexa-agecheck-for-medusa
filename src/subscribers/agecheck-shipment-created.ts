import type { SubscriberArgs, SubscriberConfig } from "@medusajs/framework"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { reportOrderShipment } from "../lib/shipment"

// core shipment.created (createOrderShipmentWorkflow: the dashboard's Mark as shipped and an OMS's
// shipment call) carries the fulfillment id. Tells AgeCheck the order shipped, once; an order that
// shipped without being cleared is stamped and alerted (the engine's reconciler flags it too). A
// failure rethrows so a bus with retries re-runs it; the daily report-shipments job backfills.
export default async function agecheckShipmentCreatedHandler({ event: { data }, container }: SubscriberArgs<{ id: string }>) {
  if (!data?.id) return
  const query = container.resolve(ContainerRegistrationKeys.QUERY)
  const { data: links } = await query.graph({ entity: "order_fulfillment", fields: ["order_id"], filters: { fulfillment_id: data.id } })
  const orderId = links?.[0]?.order_id as string | undefined
  if (!orderId) return
  await reportOrderShipment(container, orderId, "shipment_created")
}

export const config: SubscriberConfig = {
  event: "shipment.created",
  context: { subscriberId: "navexa-agecheck-shipment-created" },
}
