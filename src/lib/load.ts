// Query reads of carts and orders, with exactly the fields the AgeCheck paths use.
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import type { MedusaAddress } from "./address"
import type { RequirementSubject } from "./requirement"

type Container = { resolve: (key: string) => any }

export type ShippingMethodRow = { shipping_option_id?: string | null }

export type AgeCheckCart = {
  id: string
  email?: string | null
  customer_id?: string | null
  sales_channel_id?: string | null
  completed_at?: string | Date | null
  metadata?: Record<string, unknown> | null
  shipping_address?: MedusaAddress | null
  billing_address?: MedusaAddress | null
  shipping_methods?: ShippingMethodRow[] | null
}

export type AgeCheckOrder = {
  id: string
  status?: string | null
  created_at?: string | Date | null
  email?: string | null
  customer_id?: string | null
  customer?: { id?: string | null; has_account?: boolean | null } | null
  sales_channel_id?: string | null
  metadata?: Record<string, unknown> | null
  shipping_address?: MedusaAddress | null
  billing_address?: MedusaAddress | null
  shipping_methods?: ShippingMethodRow[] | null
  cart?: { id?: string | null } | null
}

export const CART_FIELDS = [
  "id",
  "email",
  "customer_id",
  "sales_channel_id",
  "completed_at",
  "metadata",
  "shipping_address.*",
  "billing_address.*",
  "shipping_methods.shipping_option_id",
]

export const ORDER_FIELDS = [
  "id",
  "status",
  "created_at",
  "email",
  "customer_id",
  "customer.id",
  "customer.has_account",
  "sales_channel_id",
  "metadata",
  "shipping_address.*",
  "billing_address.*",
  "shipping_methods.shipping_option_id",
  "cart.id",
]

const query = (container: Container) => container.resolve(ContainerRegistrationKeys.QUERY)

export async function loadCart(container: Container, cartId: string): Promise<AgeCheckCart | null> {
  const { data } = await query(container).graph({ entity: "cart", fields: CART_FIELDS, filters: { id: cartId } })
  return (data?.[0] as AgeCheckCart | undefined) ?? null
}

export async function loadOrder(container: Container, orderId: string): Promise<AgeCheckOrder | null> {
  const { data } = await query(container).graph({ entity: "order", fields: ORDER_FIELDS, filters: { id: orderId } })
  return (data?.[0] as AgeCheckOrder | undefined) ?? null
}

/**
 * Whether every shipping method is a pickup option: its shipping option's service zone belongs to a
 * fulfillment set of type "pickup". False without methods, or for a method with no option.
 */
export async function allPickup(container: Container, methods: ShippingMethodRow[] | null | undefined): Promise<boolean> {
  const list = methods ?? []
  if (!list.length) return false
  const ids = list.map((m) => m.shipping_option_id)
  if (ids.some((id) => !id)) return false
  const { data } = await query(container).graph({
    entity: "shipping_option",
    fields: ["id", "service_zone.fulfillment_set.type"],
    filters: { id: [...new Set(ids as string[])] },
  })
  const types = new Map<string, string>((data ?? []).map((o: any) => [o.id, String(o?.service_zone?.fulfillment_set?.type ?? "")]))
  return (ids as string[]).every((id) => types.get(id)?.toLowerCase() === "pickup")
}

/** An order's items and fulfilments, as shippedInFull reads them. */
export type ShipStateOrder = {
  items?: Array<{ quantity?: unknown; detail?: { fulfilled_quantity?: unknown } | null } | null> | null
  fulfillments?: Array<{ shipped_at?: unknown; delivered_at?: unknown; canceled_at?: unknown } | null> | null
}

export const SHIP_STATE_FIELDS = [
  "id",
  "items.quantity",
  "items.detail.fulfilled_quantity",
  "fulfillments.shipped_at",
  "fulfillments.delivered_at",
  "fulfillments.canceled_at",
]

const quantity = (v: unknown): number => (v === null || v === undefined || v === "" ? NaN : Number(v))

/**
 * Whether the order has left in full: every item is fulfilled and every live (not canceled)
 * fulfilment has shipped or been delivered, so a hold has nothing left to stop. False with no live
 * fulfilment, an item not fully fulfilled (a partly fulfilled order), or a fulfilment packed but not
 * shipped: there the hold still stops the rest.
 */
export function isShippedInFull(order: ShipStateOrder): boolean {
  const live = (order.fulfillments ?? []).filter((f) => f && !f.canceled_at)
  if (!live.length || live.some((f) => !f!.shipped_at && !f!.delivered_at)) return false
  const items = (order.items ?? []).filter(Boolean)
  if (!items.length) return false
  return items.every((i) => {
    const ordered = quantity(i!.quantity)
    const fulfilled = quantity(i!.detail?.fulfilled_quantity)
    return Number.isFinite(ordered) && Number.isFinite(fulfilled) && fulfilled >= ordered
  })
}

/**
 * isShippedInFull for an order by id (false when it does not exist). Read only for an untracked order
 * (lib/jobs.ts, lib/admin-order.ts): one that shipped in full before anything checked it, while checks
 * were off, is neither alerted nor retried.
 */
export async function shippedInFull(container: Container, orderId: string): Promise<boolean> {
  const { data } = await query(container).graph({ entity: "order", fields: SHIP_STATE_FIELDS, filters: { id: orderId } })
  const order = data?.[0] as ShipStateOrder | undefined
  return order ? isShippedInFull(order) : false
}

export async function cartSubject(container: Container, cart: AgeCheckCart): Promise<RequirementSubject> {
  return {
    kind: "cart",
    metadata: cart.metadata,
    sales_channel_id: cart.sales_channel_id,
    allPickup: await allPickup(container, cart.shipping_methods),
  }
}

export async function orderSubject(container: Container, order: AgeCheckOrder): Promise<RequirementSubject> {
  return {
    kind: "order",
    metadata: order.metadata,
    sales_channel_id: order.sales_channel_id,
    cart_id: order.cart?.id ?? null,
    allPickup: await allPickup(container, order.shipping_methods),
    created_at: order.created_at,
  }
}
