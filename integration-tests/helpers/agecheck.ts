// Integration helpers: the mock AgeCheck engine (a child process: tests/mock-agecheck/server.mjs, the
// vendored WooCommerce mock), the store's data (region, channel, publishable key, stock location,
// shipping option, product), the storefront checkout steps, an admin token, and a signed webhook.
import { spawn, type ChildProcess } from "child_process"
import { createHmac } from "crypto"
import path from "path"
import jwt from "jsonwebtoken"
import {
  createApiKeysWorkflow,
  createProductsWorkflow,
  createRegionsWorkflow,
  createSalesChannelsWorkflow,
  createShippingOptionsWorkflow,
  createShippingProfilesWorkflow,
  createStockLocationsWorkflow,
  linkSalesChannelsToApiKeyWorkflow,
  linkSalesChannelsToStockLocationWorkflow,
} from "@medusajs/medusa/core-flows"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import type { MedusaContainer } from "@medusajs/framework/types"

export const MOCK_URL = process.env.AGECHECK_MOCK_URL as string
export const WEBHOOK_SECRET = "fixture-webhook-secret"
export const JWT_SECRET = "agecheck-fixture-jwt"

// ---------------------------------------------------------------- mock engine

let mock: ChildProcess | null = null

/** Starts the mock engine on AGECHECK_MOCK_PORT and waits for its health check. */
export async function startMock(): Promise<void> {
  const script = path.resolve(__dirname, "../../tests/mock-agecheck/server.mjs")
  mock = spawn(process.execPath, [script, "--port", String(process.env.AGECHECK_MOCK_PORT), "--host", "127.0.0.1"], { stdio: "ignore" })
  const deadline = Date.now() + 15000
  while (Date.now() < deadline) {
    try {
      if ((await fetch(`${MOCK_URL}/__mock/health`)).ok) return
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 100))
  }
  throw new Error("mock AgeCheck engine did not start")
}

export async function stopMock(): Promise<void> {
  const child = mock
  mock = null
  if (!child || child.exitCode !== null) return
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()))
  child.kill("SIGTERM")
  await exited
}

export async function mockPost(pathname: string, body: unknown = {}): Promise<any> {
  const res = await fetch(`${MOCK_URL}${pathname}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })
  return res.json()
}

export async function mockGet(pathname: string): Promise<any> {
  return (await fetch(`${MOCK_URL}${pathname}`)).json()
}

/** The shopper presses Pass (or Fail) on the hosted page the start route handed out. */
export async function decideOnHostedPage(hostedUrl: string, decision: "pass" | "fail"): Promise<void> {
  const res = await fetch(hostedUrl, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: `decision=${decision}`,
    redirect: "manual",
  })
  if (res.status !== 303 && res.status !== 200) throw new Error(`hosted page answered ${res.status}`)
}

/** A delivery signed as the engine signs it (X-Webhook-Signature-V2 over "timestamp.body"). */
export function signedWebhook(body: Record<string, unknown>, secret = WEBHOOK_SECRET) {
  const raw = JSON.stringify(body)
  const ts = String(Math.floor(Date.now() / 1000))
  const sig = createHmac("sha256", secret).update(`${ts}.`).update(raw).digest("hex")
  return { raw, headers: { "content-type": "application/json", "x-webhook-timestamp": ts, "x-webhook-signature-v2": sig, "x-webhook-event-id": "whd_test" } }
}

// ---------------------------------------------------------------- store data

export type Store = {
  regionId: string
  salesChannelId: string
  wholesaleChannelId: string
  publishableKey: string
  wholesaleKey: string
  stockLocationId: string
  shippingOptionId: string
  variantId: string
}

export async function seedStore(container: MedusaContainer): Promise<Store> {
  const link = container.resolve(ContainerRegistrationKeys.LINK)
  const fulfillment = container.resolve(Modules.FULFILLMENT)

  const { result: channels } = await createSalesChannelsWorkflow(container).run({
    input: { salesChannelsData: [{ name: "Storefront" }, { name: "Wholesale" }] },
  })
  const [store, wholesale] = channels
  const { result: keys } = await createApiKeysWorkflow(container).run({
    input: {
      api_keys: [
        { title: "Storefront", type: "publishable", created_by: "" },
        { title: "Wholesale", type: "publishable", created_by: "" },
      ],
    },
  })
  await linkSalesChannelsToApiKeyWorkflow(container).run({ input: { id: keys[0].id, add: [store.id] } })
  await linkSalesChannelsToApiKeyWorkflow(container).run({ input: { id: keys[1].id, add: [wholesale.id] } })

  const { result: regions } = await createRegionsWorkflow(container).run({
    input: { regions: [{ name: "North America", currency_code: "usd", countries: ["us", "ca"], payment_providers: ["pp_system_default"] }] },
  })
  const { result: locations } = await createStockLocationsWorkflow(container).run({
    input: { locations: [{ name: "Warehouse", address: { address_1: "1 Depot Rd", city: "Austin", country_code: "US" } }] },
  })
  const location = locations[0]
  await link.create({ [Modules.STOCK_LOCATION]: { stock_location_id: location.id }, [Modules.FULFILLMENT]: { fulfillment_provider_id: "manual_manual" } })
  await linkSalesChannelsToStockLocationWorkflow(container).run({ input: { id: location.id, add: [store.id, wholesale.id] } })

  const { result: profiles } = await createShippingProfilesWorkflow(container).run({ input: { data: [{ name: "Default", type: "default" }] } })
  const profile = profiles[0]
  const set = await fulfillment.createFulfillmentSets({
    name: "Warehouse shipping",
    type: "shipping",
    service_zones: [{ name: "North America", geo_zones: [{ country_code: "us", type: "country" }, { country_code: "ca", type: "country" }] }],
  })
  await link.create({ [Modules.STOCK_LOCATION]: { stock_location_id: location.id }, [Modules.FULFILLMENT]: { fulfillment_set_id: set.id } })
  const { result: options } = await createShippingOptionsWorkflow(container).run({
    input: [
      {
        name: "Standard",
        price_type: "flat",
        provider_id: "manual_manual",
        service_zone_id: set.service_zones[0].id,
        shipping_profile_id: profile.id,
        type: { label: "Standard", description: "Ships in 2 days", code: "standard" },
        prices: [
          { currency_code: "usd", amount: 10 },
          { region_id: regions[0].id, amount: 10 },
        ],
        rules: [
          { attribute: "enabled_in_store", value: "true", operator: "eq" },
          { attribute: "is_return", value: "false", operator: "eq" },
        ],
      },
    ] as any,
  })
  const { result: products } = await createProductsWorkflow(container).run({
    input: {
      products: [
        {
          title: "Pod",
          status: "published",
          shipping_profile_id: profile.id,
          options: [{ title: "Size", values: ["One"] }],
          variants: [{ title: "One", sku: `POD-${Date.now()}`, options: { Size: "One" }, manage_inventory: false, prices: [{ amount: 25, currency_code: "usd" }] }],
          sales_channels: [{ id: store.id }, { id: wholesale.id }],
        },
      ],
    } as any,
  })
  return {
    regionId: regions[0].id,
    salesChannelId: store.id,
    wholesaleChannelId: wholesale.id,
    publishableKey: keys[0].token,
    wholesaleKey: keys[1].token,
    stockLocationId: location.id,
    shippingOptionId: options[0].id,
    variantId: products[0].variants[0].id,
  }
}

// ---------------------------------------------------------------- storefront

export const ADDRESS = {
  first_name: "Ada",
  last_name: "Lovelace",
  address_1: "12 Main St",
  city: "Springfield",
  province: "us-ca",
  postal_code: "90210",
  country_code: "us",
  phone: "5555550100",
}

const ok = { validateStatus: () => true }

/** A cart ready to complete except for AgeCheck: items, US addresses, a shipping method, a payment session. */
export async function readyCart(api: any, store: Store, opts: { key?: string; address?: Record<string, unknown> } = {}) {
  const headers = { "x-publishable-api-key": opts.key ?? store.publishableKey }
  const address = opts.address ?? ADDRESS
  const created = await api.post(
    "/store/carts",
    { region_id: store.regionId, email: "ada@example.com", items: [{ variant_id: store.variantId, quantity: 1 }], shipping_address: address, billing_address: address },
    { headers }
  )
  const cart = created.data.cart
  await api.post(`/store/carts/${cart.id}/shipping-methods`, { option_id: store.shippingOptionId }, { headers })
  const pc = await api.post("/store/payment-collections", { cart_id: cart.id }, { headers })
  const collection = pc.data.payment_collection
  const sessions = await api.post(`/store/payment-collections/${collection.id}/payment-sessions`, { provider_id: "pp_system_default" }, { headers })
  const session = sessions.data.payment_collection.payment_sessions[0]
  return { cartId: cart.id as string, headers, paymentCollectionId: collection.id as string, sessionId: session.id as string }
}

export async function startCheck(api: any, cartId: string, headers: Record<string, string>) {
  return (await api.post(`/store/carts/${cartId}/agecheck/start`, {}, { headers, ...ok })).data
}

export async function refreshCheck(api: any, cartId: string, headers: Record<string, string>) {
  return (await api.post(`/store/carts/${cartId}/agecheck/refresh`, {}, { headers, ...ok })).data
}

export async function complete(api: any, cartId: string, headers: Record<string, string>) {
  return api.post(`/store/carts/${cartId}/complete`, {}, { headers, ...ok })
}

// ---------------------------------------------------------------- admin

export function adminHeaders(): Record<string, string> {
  const token = jwt.sign({ actor_id: "user_fixture", actor_type: "user", auth_identity_id: "authid_fixture", app_metadata: { user_id: "user_fixture" } }, JWT_SECRET, {
    expiresIn: "1h",
  })
  return { authorization: `Bearer ${token}` }
}

export async function orderMetadata(container: MedusaContainer, orderId: string): Promise<Record<string, any>> {
  const { data } = await container.resolve(ContainerRegistrationKeys.QUERY).graph({ entity: "order", fields: ["id", "metadata", "status"], filters: { id: orderId } })
  return (data[0]?.metadata ?? {}) as Record<string, any>
}

/** Waits until `check` holds (subscribers run after the request answers). */
export async function waitFor<T>(read: () => Promise<T>, check: (v: T) => boolean, ms = 15000): Promise<T> {
  const deadline = Date.now() + ms
  let last = await read()
  while (!check(last)) {
    if (Date.now() > deadline) throw new Error(`timed out waiting; last value: ${JSON.stringify(last)}`)
    await new Promise((r) => setTimeout(r, 150))
    last = await read()
  }
  return last
}

export async function orderItems(container: MedusaContainer, orderId: string): Promise<Array<{ id: string; quantity: number }>> {
  const { data } = await container.resolve(ContainerRegistrationKeys.QUERY).graph({ entity: "order", fields: ["items.id", "items.quantity"], filters: { id: orderId } })
  return (data[0]?.items ?? []).map((i: any) => ({ id: i.id, quantity: Number(i.quantity) }))
}
