// Pre-payment mode in a fixture app that has ITS OWN completeCartWorkflow validate hook calling
// agecheckValidateCompleteCart (Zavro's case). Booting it at all proves the plugin registers no
// validate hook. Scenarios: a cart cannot complete without a pass (route path and payment-webhook
// path), forged cart keys are refused, a pass completes it and the order clears on order.placed,
// the admin guards hold, and shipment.created reports the shipment.
process.env.AGECHECK_FIXTURE_MODE = "pre-payment"

import path from "path"
import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { processPaymentWorkflow } from "@medusajs/medusa/core-flows"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import {
  adminHeaders,
  complete,
  decideOnHostedPage,
  mockGet,
  mockPost,
  orderItems,
  orderMetadata,
  readyCart,
  refreshCheck,
  seedStore,
  startCheck,
  startMock,
  stopMock,
  waitFor,
  type Store,
} from "../helpers/agecheck"

jest.setTimeout(120 * 1000)

beforeAll(startMock)
afterAll(stopMock)

medusaIntegrationTestRunner({
  cwd: path.join(__dirname, "../app"),
  testSuite: ({ api, getContainer }) => {
    let store: Store

    beforeAll(async () => {
      store = await seedStore(getContainer())
    })

    beforeEach(async () => {
      await mockPost("/__mock/reset")
    })

    it("boots with the host's own validate hook, and the host hook runs the plugin's check", async () => {
      const { cartId, headers } = await readyCart(api, store)
      const before = (globalThis as { __hostValidateRuns?: number }).__hostValidateRuns ?? 0
      const res = await complete(api, cartId, headers)
      expect(res.status).toBe(400)
      expect(res.data.message).toBe("This order has not been age-verified. Please confirm you are 21 or older and try again.")
      expect((globalThis as { __hostValidateRuns?: number }).__hostValidateRuns).toBe(before + 1)
    })

    it("refuses completion until the shopper passes, then completes, clears on order.placed and ships", async () => {
      const container = getContainer()
      const { cartId, headers } = await readyCart(api, store)

      const start = await startCheck(api, cartId, headers)
      expect(start).toMatchObject({ v: 1, required: true, status: "pending" })
      expect(start.hosted_url).toMatch(/\/v\/[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/)
      expect(JSON.stringify(start)).not.toMatch(/acv_/)

      // The engine got no DOB, the intended ship-to and name check NONE.
      const requests = await mockGet("/__mock/requests")
      const create = requests.find((r: any) => r.rpc === "CreateVerification")
      expect(create.key).toBe("liveStart")
      expect(create.body).toMatchObject({
        documentNameCheck: "DOCUMENT_NAME_CHECK_NONE",
        intendedShipTo: { line1: "12 Main St", city: "Springfield", region: "CA", postalCode: "90210", country: "US" },
        returnUrl: "http://localhost:8888/checkout",
      })
      expect(create.body.identity?.dob).toBeUndefined()

      // Not passed yet: refused with "finish your ID check".
      expect((await complete(api, cartId, headers)).data.message).toMatch(/ID check isn't finished/)

      await decideOnHostedPage(start.hosted_url, "pass")
      expect(await refreshCheck(api, cartId, headers)).toEqual({ v: 1, required: true, status: "passed" })

      // The cart carries the plugin's stamp, which the order inherits at creation, so an external
      // OMS holds the order from its first read.
      const cart = await container.resolve(Modules.CART).retrieveCart(cartId)
      expect(cart.metadata).toEqual({ agecheck_status: "held" })
      const done = await complete(api, cartId, headers)
      expect(done.status).toBe(200)
      expect(done.data.type).toBe("order")
      const orderId = done.data.order.id
      expect(["held", "cleared"]).toContain((await orderMetadata(container, orderId)).agecheck_status)

      const meta = await waitFor(
        () => orderMetadata(container, orderId),
        (m) => m.agecheck_status === "cleared"
      )
      expect(meta).toMatchObject({ agecheck_bound_by: "checkout", agecheck_verification_id: expect.stringMatching(/^acv_/) })
      const rpcs = (await mockGet("/__mock/requests")).map((r: any) => `${r.rpc}:${r.key}`)
      expect(rpcs).toEqual(expect.arrayContaining(["AttachOrder:liveFulfilment", "GetClearance:liveFulfilment"]))

      // Cleared: fulfilment is allowed, and the shipment is reported once (shipment.created).
      const items = await orderItems(container, orderId)
      const ful = await api.post(`/admin/orders/${orderId}/fulfillments`, { items, location_id: store.stockLocationId }, { headers: adminHeaders(), validateStatus: () => true })
      expect(ful.status).toBe(200)
      const { data: fulfilled } = await container
        .resolve(ContainerRegistrationKeys.QUERY)
        .graph({ entity: "order", fields: ["fulfillments.id"], filters: { id: orderId } })
      const fulfillmentId = fulfilled[0].fulfillments[0].id
      const ship = await api.post(
        `/admin/orders/${orderId}/fulfillments/${fulfillmentId}/shipments`,
        { items },
        { headers: adminHeaders(), validateStatus: () => true }
      )
      expect(ship.status).toBe(200)
      const state = await waitFor(
        () => mockGet("/__mock/verifications"),
        (s: any) => s.shipments.length === 1
      )
      expect(state.shipments[0]).toMatchObject({ orderExternalId: orderId, livemode: true, flagged: false })
      await waitFor(
        () => orderMetadata(container, orderId),
        (m) => typeof m.agecheck_shipment_reported_at === "string"
      )
    })

    it("refuses completion on the payment-webhook path (processPaymentWorkflow) too", async () => {
      const container = getContainer()
      const { cartId, sessionId } = await readyCart(api, store)
      await processPaymentWorkflow(container).run({ input: { action: "authorized", data: { session_id: sessionId, amount: 35 } } as any })
      const query = container.resolve(ContainerRegistrationKeys.QUERY)
      const { data: links } = await query.graph({ entity: "order_cart", fields: ["order_id"], filters: { cart_id: cartId } })
      expect(links).toEqual([])
      const cart = await container.resolve(Modules.CART).retrieveCart(cartId)
      expect(cart.completed_at).toBeFalsy()
    })

    it("refuses forged agecheck keys: the store route refuses them, and a forged cart cannot complete", async () => {
      const container = getContainer()
      const { cartId, headers } = await readyCart(api, store)
      const write = await api.post(`/store/carts/${cartId}`, { metadata: { agecheck_status: "cleared" } }, { headers, validateStatus: () => true })
      expect(write.status).toBe(400)
      // Forged around the route (as if a store route let it through): completion still refuses.
      await container.resolve(Modules.CART).updateCarts(cartId, { metadata: { agecheck_status: "cleared" } })
      const res = await complete(api, cartId, headers)
      expect(res.status).toBe(400)
      expect(res.data.message).toMatch(/not been age-verified/)
    })

    it("a failed check answers failed and the cart cannot complete", async () => {
      const { cartId, headers } = await readyCart(api, store)
      const start = await startCheck(api, cartId, headers)
      await decideOnHostedPage(start.hosted_url, "fail")
      expect(await refreshCheck(api, cartId, headers)).toMatchObject({ status: "failed", code: "failed" })
      expect((await complete(api, cartId, headers)).data.message).toMatch(/couldn't verify your age/)
    })

    it("refuses a non-US ship-to at start", async () => {
      const { cartId, headers } = await readyCart(api, store, {
        address: { first_name: "Ada", last_name: "Lovelace", address_1: "1 Queen St", city: "Toronto", province: "on", postal_code: "M5H 2N2", country_code: "ca" },
      })
      expect(await startCheck(api, cartId, headers)).toMatchObject({ status: "refused", code: "non_us" })
    })

    it("admin: the order widget route reads the state, and staff cannot write agecheck_* keys", async () => {
      const container = getContainer()
      const { cartId, headers } = await readyCart(api, store)
      const start = await startCheck(api, cartId, headers)
      await decideOnHostedPage(start.hosted_url, "pass")
      await refreshCheck(api, cartId, headers)
      const orderId = (await complete(api, cartId, headers)).data.order.id
      await waitFor(
        () => orderMetadata(container, orderId),
        (m) => m.agecheck_status === "cleared"
      )
      const summary = await api.get(`/admin/orders/${orderId}/agecheck`, { headers: adminHeaders() })
      expect(summary.data).toMatchObject({ agecheck: { guarded: true, status: "cleared", bound_by: "checkout" }, test_mode: false })
      const write = await api.post(`/admin/orders/${orderId}`, { metadata: { agecheck_status: "pending" } }, { headers: adminHeaders(), validateStatus: () => true })
      expect(write.status).toBe(409)
      expect(write.data).toMatchObject({ code: "agecheck_metadata_locked" })
      const moved = await api.post(`/admin/orders/${orderId}`, { shipping_address: { address_1: "99 Elsewhere" } }, { headers: adminHeaders(), validateStatus: () => true })
      expect(moved.status).toBe(409)
      const status = await api.get("/admin/agecheck/status", { headers: adminHeaders() })
      expect(status.data).toMatchObject({ mode: "pre-payment", problems: [], keys: { start: { livemode: true }, fulfillment: { livemode: true } } })
    })
  },
})
