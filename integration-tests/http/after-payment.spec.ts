// After-payment mode: the order is accepted and held, an order-bound verification is started and its
// shopper emailed a link (SendVerificationLink, recorded by the mock), every admin fulfilment route
// answers 409 agecheck_held until a signed webhook releases the order, and a staff-created
// (cartless) order, a converted draft, is held by default too; no draft carries an agecheck_* key.
process.env.AGECHECK_FIXTURE_MODE = "after-payment"

import path from "path"
import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { Modules } from "@medusajs/framework/utils"
import {
  ADDRESS,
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

    const admin = () => ({ headers: adminHeaders(), validateStatus: () => true })
    const draftBody = (metadata?: Record<string, unknown>) => ({
      region_id: store.regionId,
      sales_channel_id: store.salesChannelId,
      email: "ada@example.com",
      items: [{ variant_id: store.variantId, quantity: 1 }],
      shipping_address: ADDRESS,
      billing_address: ADDRESS,
      ...(metadata ? { metadata } : {}),
    })

    it("a converted draft is a staff order and is held; drafts never take an agecheck_* key, by route or workflow runner", async () => {
      const container = getContainer()
      const forgedCreate = await api.post("/admin/draft-orders", draftBody({ agecheck_status: "cleared", note: "phone order" }), admin())
      expect(forgedCreate.status).toBe(409)
      expect(forgedCreate.data).toMatchObject({ code: "agecheck_metadata_locked", keys: ["agecheck_status"] })

      const created = await api.post("/admin/draft-orders", draftBody({ note: "phone order" }), admin())
      expect(created.status).toBe(200)
      const draftId = created.data.draft_order.id
      const forgedUpdate = await api.post(`/admin/draft-orders/${draftId}`, { metadata: { agecheck_status: "cleared" } }, admin())
      expect(forgedUpdate.status).toBe(409)
      expect(forgedUpdate.data).toMatchObject({ code: "agecheck_metadata_locked" })
      expect((await api.post(`/admin/draft-orders/${draftId}`, { metadata: { note: "call first" } }, admin())).status).toBe(200)
      for (const id of ["create-orders", "update-draft-order", "convert-draft-order"]) {
        const run = await api.post(`/admin/workflows-executions/${id}/run`, { input: { id: draftId, metadata: { agecheck_status: "cleared" } } }, admin())
        expect(run.status).toBe(409)
        expect(run.data).toMatchObject({ code: "agecheck_workflow_blocked" })
      }

      // Converted (same order row, order.placed): held under staffOrders "hold", checked by email link.
      expect((await api.post(`/admin/draft-orders/${draftId}/convert-to-order`, {}, admin())).status).toBe(200)
      const meta = await waitFor(
        () => orderMetadata(container, draftId),
        (m) => m.agecheck_status === "pending" && typeof m.agecheck_verification_id === "string"
      )
      expect(meta).toMatchObject({ agecheck_bound_by: "order", note: "call first" })
      const items = await orderItems(container, draftId)
      const blocked = await api.post(`/admin/orders/${draftId}/fulfillments`, { items, location_id: store.stockLocationId }, admin())
      expect(blocked.status).toBe(409)
      expect(blocked.data).toMatchObject({ code: "agecheck_held", status: "pending" })
    })

    it("a cleared state written on a draft around the routes never ships: the block refuses it and the release run drops it", async () => {
      const container = getContainer()
      const created = await api.post("/admin/draft-orders", draftBody(), admin())
      expect(created.status).toBe(200)
      const draftId = created.data.draft_order.id
      // As a path the plugin does not guard would (in-process code, an import, a script).
      await container
        .resolve(Modules.ORDER)
        .updateOrders([{ id: draftId, metadata: { agecheck_status: "cleared", agecheck_cleared_at: new Date().toISOString() } }])
      expect((await api.post(`/admin/draft-orders/${draftId}/convert-to-order`, {}, admin())).status).toBe(200)
      const items = await orderItems(container, draftId)
      // No verification bound: not a clearance, whether or not the release run has started.
      const first = await api.post(`/admin/orders/${draftId}/fulfillments`, { items, location_id: store.stockLocationId }, admin())
      expect(first.status).toBe(409)
      expect(first.data).toMatchObject({ code: "agecheck_held" })
      const meta = await waitFor(
        () => orderMetadata(container, draftId),
        (m) => m.agecheck_status === "pending" && typeof m.agecheck_verification_id === "string"
      )
      expect(meta.agecheck_cleared_at).toBeUndefined()
      const requests = await mockGet("/__mock/requests")
      expect(requests.map((r: any) => r.rpc)).toEqual(expect.arrayContaining(["CreateVerification", "GetClearance"]))
      const again = await api.post(`/admin/orders/${draftId}/fulfillments`, { items, location_id: store.stockLocationId }, admin())
      expect(again.status).toBe(409)
      expect(again.data).toMatchObject({ code: "agecheck_held", status: "pending" })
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
