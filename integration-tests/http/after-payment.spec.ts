// After-payment mode: the order is accepted and held, an order-bound verification is started and its
// shopper emailed a link (SendVerificationLink, recorded by the mock), every admin fulfilment route
// answers 409 agecheck_held until a signed webhook releases the order, and a staff-created
// (cartless) order is held by default too.
process.env.AGECHECK_FIXTURE_MODE = "after-payment"

import path from "path"
import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import {
  adminHeaders,
  complete,
  mockGet,
  mockPost,
  orderItems,
  orderMetadata,
  readyCart,
  seedStore,
  signedWebhook,
  startCheck,
  startMock,
  stopMock,
  waitFor,
  type Store,
} from "../helpers/agecheck"

jest.setTimeout(120 * 1000)

beforeAll(startMock)
afterAll(() => {
  delete process.env.AGECHECK_FIXTURE_MODE
  return stopMock()
})

medusaIntegrationTestRunner({
  cwd: path.join(__dirname, "../app"),
  testSuite: ({ api, getContainer }) => {
    let store: Store

    beforeAll(async () => {
      store = await seedStore(getContainer())
    })

    beforeEach(async () => {
      await mockPost("/__mock/reset")
      await mockPost("/__mock/config", { links: "on" })
    })

    it("holds the order, emails a link, blocks fulfilment with 409 until a signed webhook releases it", async () => {
      const container = getContainer()
      const { cartId, headers } = await readyCart(api, store)
      // after-payment: start only stamps the cart; nothing to do before payment.
      expect(await startCheck(api, cartId, headers)).toMatchObject({ required: false, status: "none", after_payment: true })
      const done = await complete(api, cartId, headers)
      expect(done.status).toBe(200)
      const orderId = done.data.order.id
      expect(["held", "pending"]).toContain((await orderMetadata(container, orderId)).agecheck_status)

      const meta = await waitFor(
        () => orderMetadata(container, orderId),
        // The link is sent before GetClearance records pending, in the same run.
        (m) => m.agecheck_link_state === "sent" && m.agecheck_status === "pending"
      )
      expect(meta).toMatchObject({ agecheck_status: "pending", agecheck_bound_by: "order", agecheck_verification_id: expect.stringMatching(/^acv_/) })
      const vid = meta.agecheck_verification_id

      const requests = await mockGet("/__mock/requests")
      const create = requests.find((r: any) => r.rpc === "CreateVerification")
      expect(create).toMatchObject({
        key: "liveFulfilment",
        body: { orderExternalId: orderId, documentNameCheck: "DOCUMENT_NAME_CHECK_REQUIRED", identity: { name: "Ada Lovelace", email: "ada@example.com" } },
      })
      expect(create.body.identity.dob).toBeUndefined()
      const state = await mockGet("/__mock/verifications")
      expect(state.links).toHaveLength(1)
      expect(state.links[0]).toMatchObject({ verificationId: vid, returnUrl: "http://localhost:8888/" })

      // Held: the dashboard's Create fulfillment (and an OMS calling the same route) gets 409.
      const items = await orderItems(container, orderId)
      const blocked = await api.post(`/admin/orders/${orderId}/fulfillments`, { items, location_id: store.stockLocationId }, { headers: adminHeaders(), validateStatus: () => true })
      expect(blocked.status).toBe(409)
      expect(blocked.data).toMatchObject({ code: "agecheck_held", status: "pending" })
      const viaRunner = await api.post(`/admin/workflows-executions/create-order-fulfillment/run`, { input: { order_id: orderId, items } }, { headers: adminHeaders(), validateStatus: () => true })
      expect(viaRunner.status).toBe(409)

      // A bad signature changes nothing.
      const forged = signedWebhook({ event_id: "acve_1", verification_id: vid, state: "passed", order_external_id: orderId }, "wrong-secret")
      const refused = await api.post("/webhooks/agecheck", forged.raw, { headers: forged.headers, validateStatus: () => true })
      expect(refused.status).toBe(401)

      // The shopper passes on the emailed link's page; AgeCheck delivers the signed webhook.
      await mockPost("/__mock/decide", { id: vid, status: "passed", passClass: "doc_only" })
      const delivery = signedWebhook({ event_id: "acve_2", organization_id: "org_mock000001", verification_id: vid, state: "passed", order_external_id: orderId })
      const hook = await api.post("/webhooks/agecheck", delivery.raw, { headers: delivery.headers, validateStatus: () => true })
      expect(hook.status).toBe(200)
      expect(await orderMetadata(container, orderId)).toMatchObject({ agecheck_status: "cleared" })

      const ful = await api.post(`/admin/orders/${orderId}/fulfillments`, { items, location_id: store.stockLocationId }, { headers: adminHeaders(), validateStatus: () => true })
      expect(ful.status).toBe(200)
    })

    it("a failed check denies the order and cancels it (deniedOrders default cancel)", async () => {
      const container = getContainer()
      const { cartId, headers } = await readyCart(api, store)
      const orderId = (await complete(api, cartId, headers)).data.order.id
      const meta = await waitFor(
        () => orderMetadata(container, orderId),
        (m) => typeof m.agecheck_verification_id === "string" && m.agecheck_status === "pending"
      )
      await mockPost("/__mock/decide", { id: meta.agecheck_verification_id, status: "failed" })
      const delivery = signedWebhook({ event_id: "acve_3", verification_id: meta.agecheck_verification_id, state: "failed", order_external_id: orderId })
      expect((await api.post("/webhooks/agecheck", delivery.raw, { headers: delivery.headers, validateStatus: () => true })).status).toBe(200)
      const order = await api.get(`/admin/orders/${orderId}?fields=id,status,metadata`, { headers: adminHeaders() })
      expect(order.data.order.status).toBe("canceled")
      expect(order.data.order.metadata).toMatchObject({ agecheck_status: "denied", agecheck_reason: "not_verified", agecheck_denial: "canceled" })
    })

    it("refuses a non-US ship-to at checkout even in after-payment mode", async () => {
      const { cartId, headers } = await readyCart(api, store, {
        address: { first_name: "Ada", last_name: "Lovelace", address_1: "1 Queen St", city: "Toronto", province: "on", postal_code: "M5H 2N2", country_code: "ca" },
      })
      const res = await complete(api, cartId, headers)
      expect(res.status).toBe(400)
      expect(res.data.message).toMatch(/ship only to US addresses/)
    })
  },
})
