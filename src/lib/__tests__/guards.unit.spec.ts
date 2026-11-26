import {
  adminDraftOrderGuard,
  adminOrderUpdateGuard,
  agecheckMetadataChanges,
  DENIED_WORKFLOW_IDS,
  fulfilmentGuard,
  shipToChangeLocked,
  storeCartGuard,
  workflowRunGuard,
} from "../guards"
import { checkoutCart, checkoutOrder, fakeAgeCheck, fakeContainer, fakeDeps, SHIPPING } from "./fake-agecheck"

// The guards on core routes: metadata and address locks (ported from Zavro's admin-metadata-guard and
// order-shipping-edit specs), the store cart guard, the fulfilment block and the workflow-run deny list.

function env(orders = [checkoutOrder()], carts = [checkoutCart()], options = {}) {
  const e = fakeContainer(orders, { carts })
  const { deps } = fakeDeps(fakeAgeCheck().client, { options })
  e.registry.navexa_agecheck = { deps: () => deps }
  const graph = e.graph
  const base = graph.getMockImplementation()!
  graph.mockImplementation(async (args: any) => {
    if (args.entity === "order_fulfillment") return { data: args.filters.fulfillment_id === "ful_1" ? [{ order_id: "order_01" }] : [] }
    if (args.entity === "payment") return { data: [{ id: args.filters.id, payment_collection_id: "pay_col_1" }] }
    if (args.entity === "order_payment_collection") return { data: [{ order_id: "order_01" }] }
    return base(args)
  })
  return e
}

function call(guard: any, container: unknown, path: string, params: Record<string, string>, body: unknown = {}) {
  const req = { scope: container, params, body, baseUrl: "", path }
  const res: any = { statusCode: 200, body: undefined }
  res.status = jest.fn((c: number) => ((res.statusCode = c), res))
  res.json = jest.fn((b: unknown) => ((res.body = b), res))
  const next = jest.fn()
  return Promise.resolve(guard(req, res, next)).then(() => ({ res, next, passed: next.mock.calls.length === 1 && next.mock.calls[0].length === 0 }))
}

describe("agecheckMetadataChanges", () => {
  it("flags a status flip, a changed id, an added key and a removed key", () => {
    const current = { agecheck_status: "held", agecheck_verification_id: "acv_1", note: "x" }
    expect(agecheckMetadataChanges(current, { agecheck_status: "cleared" })).toEqual(["agecheck_status"])
    expect(agecheckMetadataChanges(current, { agecheck_verification_id: "acv_2" })).toEqual(["agecheck_verification_id"])
    expect(agecheckMetadataChanges(current, { agecheck_cleared_at: "now" })).toEqual(["agecheck_cleared_at"])
    expect(agecheckMetadataChanges(current, { agecheck_status: "" })).toEqual(["agecheck_status"])
  })

  it("treats null and {} as replacing the whole object, which removes every AgeCheck key", () => {
    const current = { agecheck_status: "held", agecheck_verification_id: "acv_1" }
    expect(agecheckMetadataChanges(current, {})).toEqual(["agecheck_status", "agecheck_verification_id"])
    expect(agecheckMetadataChanges(current, null)).toEqual(["agecheck_status", "agecheck_verification_id"])
  })

  it("passes edits to other keys, including the dashboard resending every AgeCheck key unchanged", () => {
    const current = { agecheck_status: "held", note: "x" }
    expect(agecheckMetadataChanges(current, { note: "y" })).toEqual([])
    expect(agecheckMetadataChanges(current, { agecheck_status: "held", note: "y" })).toEqual([])
    expect(agecheckMetadataChanges(current, undefined)).toEqual([])
  })
})

describe("storeCartGuard", () => {
  it("refuses a shopper write of any agecheck_* key, and the {} replacement that would drop the stamp", async () => {
    const e = env([], [checkoutCart({ metadata: { agecheck_status: "held" } })])
    expect((await call(storeCartGuard, e.container, "/store/carts/cart_01", { id: "cart_01" }, { metadata: { agecheck_status: "cleared" } })).res.statusCode).toBe(400)
    expect((await call(storeCartGuard, e.container, "/store/carts/cart_01", { id: "cart_01" }, { metadata: {} })).res.statusCode).toBe(400)
    expect((await call(storeCartGuard, e.container, "/store/carts/cart_01", { id: "cart_01" }, { metadata: { gift: true } })).passed).toBe(true)
    expect((await call(storeCartGuard, e.container, "/store/carts/cart_01", { id: "cart_01" }, { email: "a@b.co" })).passed).toBe(true)
    // A new cart may not start with agecheck_* keys either.
    expect((await call(storeCartGuard, e.container, "/store/carts", {}, { metadata: { agecheck_status: "held" } })).res.statusCode).toBe(400)
  })

  it("refuses a shopper setting a key an exemptMetadata rule names", async () => {
    const e = env([], [checkoutCart()], { exemptMetadata: [{ key: "source", equals: "navexa" }] })
    expect((await call(storeCartGuard, e.container, "/store/carts/cart_01", { id: "cart_01" }, { metadata: { source: "navexa" } })).res.statusCode).toBe(400)
    expect((await call(storeCartGuard, e.container, "/store/carts", {}, { metadata: { source: "anything" } })).res.statusCode).toBe(400)
    expect((await call(storeCartGuard, e.container, "/store/carts/cart_01", { id: "cart_01" }, { metadata: { gift: 1 } })).passed).toBe(true)
  })

  it("refuses a sales channel change while exempt channels exist", async () => {
    const e = env([], [checkoutCart()], { exemptSalesChannelIds: ["sc_wholesale"] })
    expect((await call(storeCartGuard, e.container, "/store/carts/cart_01", { id: "cart_01" }, { sales_channel_id: "sc_wholesale" })).res.statusCode).toBe(400)
    expect((await call(storeCartGuard, e.container, "/store/carts/cart_01", { id: "cart_01" }, { sales_channel_id: "sc_store" })).passed).toBe(true)
    const open = env([], [checkoutCart()])
    expect((await call(storeCartGuard, open.container, "/store/carts/cart_01", { id: "cart_01" }, { sales_channel_id: "sc_other" })).passed).toBe(true)
  })
})

describe("adminOrderUpdateGuard", () => {
  it("answers 409 to staff writing agecheck_status=cleared, and to clearing all metadata", async () => {
    const e = env()
    const r = await call(adminOrderUpdateGuard, e.container, "/admin/orders/order_01", { id: "order_01" }, { metadata: { agecheck_status: "cleared" } })
    expect(r.res.statusCode).toBe(409)
    expect(r.res.body).toMatchObject({ code: "agecheck_metadata_locked", keys: ["agecheck_status"] })
    expect((await call(adminOrderUpdateGuard, e.container, "/admin/orders/order_01", { id: "order_01" }, { metadata: {} })).res.statusCode).toBe(409)
    expect((await call(adminOrderUpdateGuard, e.container, "/admin/orders/order_01", { id: "order_01" }, { metadata: { note: "x" } })).passed).toBe(true)
  })

  it("locks a held order's ship-to (street, city, state, ZIP, country), not its name or phone", async () => {
    const e = env()
    expect((await call(adminOrderUpdateGuard, e.container, "/admin/orders/order_01", { id: "order_01" }, { shipping_address: { address_1: "1 New St" } })).res.body).toMatchObject({
      code: "agecheck_address_locked",
    })
    expect((await call(adminOrderUpdateGuard, e.container, "/admin/orders/order_01", { id: "order_01" }, { shipping_address: { first_name: "Augusta", phone: "555" } })).passed).toBe(true)
    expect(shipToChangeLocked({ metadata: { agecheck_status: "denied", agecheck_reason: "ship_to_mismatch" }, shipping_address: SHIPPING }, { address_1: "x" })).toBe(false)
    expect(shipToChangeLocked({ metadata: {}, shipping_address: SHIPPING }, { address_1: "x" })).toBe(false)
  })

  it("fails closed when the order can't be read", async () => {
    const e = env()
    e.graph.mockRejectedValueOnce(new Error("db down"))
    expect((await call(adminOrderUpdateGuard, e.container, "/admin/orders/order_01", { id: "order_01" }, { metadata: { a: 1 } })).res.statusCode).toBe(503)
  })
})

describe("adminDraftOrderGuard", () => {
  // A converted draft keeps its order row and metadata, so a key typed on a draft reaches the order.
  const draft = checkoutOrder({}, { id: "order_draft", status: "draft", metadata: { note: "phone order" }, cart: null })

  it("answers 409 to a draft created with any agecheck_* key, and lets other metadata through", async () => {
    const e = env([draft])
    const r = await call(adminDraftOrderGuard, e.container, "/admin/draft-orders", {}, { region_id: "reg_1", metadata: { agecheck_status: "cleared", note: "x" } })
    expect(r.res.statusCode).toBe(409)
    expect(r.res.body).toMatchObject({ code: "agecheck_metadata_locked", keys: ["agecheck_status"] })
    const forged = { agecheck_status: "held", agecheck_verification_id: "acv_1", agecheck_cleared_at: "x" }
    expect((await call(adminDraftOrderGuard, e.container, "/admin/draft-orders", {}, { metadata: forged })).res.body.keys).toEqual([
      "agecheck_cleared_at",
      "agecheck_status",
      "agecheck_verification_id",
    ])
    expect((await call(adminDraftOrderGuard, e.container, "/admin/draft-orders", {}, { metadata: { note: "x" } })).passed).toBe(true)
    expect((await call(adminDraftOrderGuard, e.container, "/admin/draft-orders", {}, { region_id: "reg_1" })).passed).toBe(true)
    expect(e.graph).not.toHaveBeenCalled()
  })

  it("answers 409 to a draft update that writes an agecheck_* key, compared with the draft's own metadata", async () => {
    const e = env([draft])
    const r = await call(adminDraftOrderGuard, e.container, "/admin/draft-orders/order_draft", { id: "order_draft" }, { metadata: { agecheck_status: "cleared" } })
    expect(r.res.statusCode).toBe(409)
    expect(r.res.body).toMatchObject({ code: "agecheck_metadata_locked", keys: ["agecheck_status"] })
    expect((await call(adminDraftOrderGuard, e.container, "/admin/draft-orders/order_draft", { id: "order_draft" }, { metadata: { note: "" } })).passed).toBe(true)
    expect((await call(adminDraftOrderGuard, e.container, "/admin/draft-orders/order_draft", { id: "order_draft" }, { metadata: {} })).passed).toBe(true)
    expect((await call(adminDraftOrderGuard, e.container, "/admin/draft-orders/order_draft", { id: "order_draft" }, { email: "a@b.co" })).passed).toBe(true)
  })

  it("fails closed when the draft can't be read", async () => {
    const e = env([draft])
    e.graph.mockRejectedValueOnce(new Error("db down"))
    expect((await call(adminDraftOrderGuard, e.container, "/admin/draft-orders/order_draft", { id: "order_draft" }, { metadata: { a: 1 } })).res.statusCode).toBe(503)
  })
})

describe("fulfilmentGuard (the fulfilment block)", () => {
  it.each([
    ["/admin/orders/order_01/fulfillments", { id: "order_01" }, {}],
    ["/admin/orders/order_01/fulfillments/ful_1/shipments", { id: "order_01", fulfillment_id: "ful_1" }, {}],
    ["/admin/orders/order_01/fulfillments/ful_1/mark-as-delivered", { id: "order_01", fulfillment_id: "ful_1" }, {}],
    ["/admin/fulfillments", {}, { order_id: "order_01" }],
    ["/admin/fulfillments/ful_1/shipment", { id: "ful_1" }, {}],
  ])("409 agecheck_held on %s for a held order", async (path, params, body) => {
    const e = env()
    const r = await call(fulfilmentGuard, e.container, path, params as any, body)
    expect(r.res.statusCode).toBe(409)
    expect(r.res.body).toMatchObject({ code: "agecheck_held", status: "held" })
    expect(r.res.body.message).toMatch(/held for age verification/)
  })

  it("allows a cleared order, an exempt one, and a fulfilment with no order", async () => {
    const cleared = env([checkoutOrder({ agecheck_status: "cleared", agecheck_verification_id: "acv_1", agecheck_cleared_at: "2026-11-25T12:00:00.000Z" })])
    expect((await call(fulfilmentGuard, cleared.container, "/admin/orders/order_01/fulfillments", { id: "order_01" })).passed).toBe(true)
    const exempt = env([checkoutOrder({}, { metadata: {}, sales_channel_id: "sc_wholesale" })], [], { exemptSalesChannelIds: ["sc_wholesale"] })
    expect((await call(fulfilmentGuard, exempt.container, "/admin/orders/order_01/fulfillments", { id: "order_01" })).passed).toBe(true)
    const e = env()
    expect((await call(fulfilmentGuard, e.container, "/admin/fulfillments", {}, { location_id: "sloc" })).passed).toBe(true)
    expect((await call(fulfilmentGuard, e.container, "/admin/fulfillments/ful_other/shipment", { id: "ful_other" })).passed).toBe(true)
  })

  it("holds a guarded order without any agecheck key (absent key = held), e.g. a staff order", async () => {
    const e = env([checkoutOrder({}, { metadata: {}, cart: null })])
    expect((await call(fulfilmentGuard, e.container, "/admin/orders/order_01/fulfillments", { id: "order_01" })).res.statusCode).toBe(409)
  })

  it("denied and pending orders are held too; only exactly cleared ships", async () => {
    for (const status of ["denied", "pending", "Cleared", "cleared "]) {
      const e = env([checkoutOrder({ agecheck_status: status })])
      expect((await call(fulfilmentGuard, e.container, "/admin/orders/order_01/fulfillments", { id: "order_01" })).res.statusCode).toBe(409)
    }
  })

  it("a bare agecheck_status cleared (typed on a draft, imported) is held: AgeCheck writes it with the verification and cleared_at", async () => {
    for (const metadata of [
      { agecheck_status: "cleared" },
      { agecheck_status: "cleared", agecheck_cleared_at: "2026-11-25T12:00:00.000Z" },
      { agecheck_status: "cleared", agecheck_verification_id: "acv_1" },
    ]) {
      for (const over of [{}, { cart: null }]) {
        const e = env([checkoutOrder(metadata, over)])
        const r = await call(fulfilmentGuard, e.container, "/admin/orders/order_01/fulfillments", { id: "order_01" })
        expect(r.res.statusCode).toBe(409)
        expect(r.res.body).toMatchObject({ code: "agecheck_held", status: "held" })
      }
    }
  })

  it("payment capture is held only with holdCapture", async () => {
    const off = env()
    expect((await call(fulfilmentGuard, off.container, "/admin/payments/pay_1/capture", { id: "pay_1" })).passed).toBe(true)
    const on = env([checkoutOrder()], [], { holdCapture: true })
    expect((await call(fulfilmentGuard, on.container, "/admin/payments/pay_1/capture", { id: "pay_1" })).res.statusCode).toBe(409)
  })

  it("fails closed (503) when the order can't be read", async () => {
    const e = env()
    e.graph.mockRejectedValueOnce(new Error("db down"))
    expect((await call(fulfilmentGuard, e.container, "/admin/orders/order_01/fulfillments", { id: "order_01" })).res.statusCode).toBe(503)
  })
})

describe("workflowRunGuard", () => {
  it("refuses the fulfilment, shipment, order and draft-order workflows through the generic runner", async () => {
    const e = env()
    expect([...DENIED_WORKFLOW_IDS]).toEqual(expect.arrayContaining(["update-order-workflow", "create-orders", "update-draft-order", "convert-draft-order"]))
    for (const id of DENIED_WORKFLOW_IDS) {
      expect((await call(workflowRunGuard, e.container, `/admin/workflows-executions/${id}/run`, { workflow_id: id })).res.statusCode).toBe(409)
    }
    expect((await call(workflowRunGuard, e.container, "/admin/workflows-executions/x/run", { workflow_id: "create-products-workflow" })).passed).toBe(true)
    expect((await call(workflowRunGuard, e.container, "/admin/workflows-executions/x/run", { workflow_id: "capture-payment-workflow" })).passed).toBe(true)
    const capture = env([], [], { holdCapture: true })
    expect((await call(workflowRunGuard, capture.container, "/x", { workflow_id: "capture-payment-workflow" })).res.statusCode).toBe(409)
  })
})
