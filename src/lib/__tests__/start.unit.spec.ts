import { shipToHash } from "../address"
import { AgeCheckError } from "../client"
import { resetMemoryRateLimits } from "../rate-limit"
import { customerRefFor, dataMatchIdentity, runStart, type StartAnswer } from "../start"
import { checkoutCart, fakeAgeCheck, fakeContainer, fakeDeps, SHIP_TO, SHIPPING } from "./fake-agecheck"

// The pre-payment start/refresh (the Woo Start.php contract): no DOB, intended_ship_to,
// document_name_check NONE, the data-match identity only when billing is the US ship-to,
// customer_ref only for the cart's own signed-in customer, one row per (cart, ship-to), rate limits,
// and the answer never carries a verification id or a key.

beforeEach(() => resetMemoryRateLimits())

function setup(cartOver = {}, opts: { options?: Record<string, unknown>; createState?: any; info?: any } = {}) {
  const ac = fakeAgeCheck(undefined, { createState: opts.createState ?? "needs_doc" })
  const env = fakeContainer([], { carts: [checkoutCart(cartOver)] })
  const { deps, rows } = fakeDeps(ac.client, { options: opts.options as any, info: opts.info })
  const call = async (action: "start" | "refresh" = "start", authCustomerId: string | null = null, ip = "203.0.113.9") =>
    (await runStart({ container: env.container, deps, cartId: "cart_01", action, authCustomerId, ip })).body as StartAnswer
  return { ...ac, ...env, deps, rows, call }
}

describe("start", () => {
  it("creates a verification with intended_ship_to, NONE, the return URL and the data-match identity, and answers a hosted URL", async () => {
    const t = setup()
    const ans = await t.call()
    expect(ans).toEqual({ v: 1, required: true, status: "pending", hosted_url: "https://agecheck.test/v/acv_100?ru=https%3A%2F%2Fshop.example%2Fcheckout" })
    const req = t.client.createVerification.mock.calls[0][0]
    expect(req).toMatchObject({
      intendedShipTo: SHIP_TO,
      documentNameCheck: "DOCUMENT_NAME_CHECK_NONE",
      returnUrl: "https://shop.example/checkout",
      identity: { name: "Ada Lovelace", residentialAddress: SHIP_TO },
    })
    expect(req.idempotencyKey).toMatch(/^cv:cart_01:[0-9a-f]{16}:0:[0-9a-f]{12}$/)
    expect(req.identity.dob).toBeUndefined()
    expect(req.identity.email).toBeUndefined()
    expect(req.customerRef).toBeUndefined()
    expect(JSON.stringify(ans)).not.toContain("acv_100\"")
    // The cart carries the stamp; the trusted state is the row.
    expect(t.carts.get("cart_01")!.metadata).toEqual({ agecheck_status: "held" })
    expect([...t.rows.values()]).toMatchObject([{ cart_id: "cart_01", ship_to_hash: shipToHash("cart_01", SHIP_TO), verification_id: "acv_100", status: "pending", start_count: 0 }])
  })

  it("sends no identity when billing is not the ship-to, and none when billing is incomplete", async () => {
    const t = setup({ billing_address: { ...SHIPPING, address_1: "1 Other St" } })
    await t.call()
    expect(t.client.createVerification.mock.calls[0][0].identity).toBeUndefined()
    expect(dataMatchIdentity({ billing_address: { ...SHIPPING, last_name: "" } }, SHIP_TO)).toBeUndefined()
    expect(dataMatchIdentity({ billing_address: { ...SHIPPING, postal_code: "90210-1234" } }, SHIP_TO)).toMatchObject({ name: "Ada Lovelace" })
  })

  it("sends customer_ref only for the cart's own signed-in customer", async () => {
    expect(customerRefFor({ customer_id: "cus_1" }, "cus_1")).toBe("cus_1")
    expect(customerRefFor({ customer_id: "cus_1" }, "cus_2")).toBeUndefined()
    expect(customerRefFor({ customer_id: "cus_1" }, null)).toBeUndefined()
    const t = setup()
    await t.call("start", "cus_1")
    expect(t.client.createVerification.mock.calls[0][0].customerRef).toBe("cus_1")
  })

  it("reuses the row's verification for the same ship-to (no second create), with a fresh hosted link", async () => {
    const t = setup()
    await t.call()
    const again = await t.call()
    expect(again.status).toBe("pending")
    expect(t.client.createVerification).toHaveBeenCalledTimes(1)
    expect(t.client.createHostedSession).toHaveBeenCalledTimes(2)
  })

  it("a new ship-to gets its own row and verification", async () => {
    const t = setup()
    await t.call()
    t.carts.get("cart_01")!.shipping_address = { ...SHIPPING, address_1: "77 New Rd" }
    await t.call()
    expect(t.client.createVerification).toHaveBeenCalledTimes(2)
    expect(t.rows.size).toBe(2)
  })

  it("a failed verification answers failed; the next start creates a new one under the next counter", async () => {
    const t = setup({}, { createState: "failed" })
    expect(await t.call()).toMatchObject({ status: "failed", code: "failed" })
    t.state.createState = "needs_doc"
    await t.call()
    expect(t.client.createVerification.mock.calls[1][0].idempotencyKey).toMatch(/:1:[0-9a-f]{12}$/)
  })

  it("a verification bound to an order since is replaced", async () => {
    const t = setup()
    await t.call()
    t.all.get("acv_100")!.orderId = "order_x"
    await t.call()
    expect(t.client.createVerification).toHaveBeenCalledTimes(2)
  })

  it("a reused (PASS_CLASS_REUSED) or data pass answers passed at once, without a hosted link", async () => {
    const t = setup({}, { createState: "passed" })
    expect(await t.call()).toEqual({ v: 1, required: true, status: "passed" })
    expect(t.client.createHostedSession).not.toHaveBeenCalled()
    expect([...t.rows.values()][0]).toMatchObject({ status: "passed", livemode: true })
  })

  it("refuses a non-US or incomplete ship-to before any AgeCheck call", async () => {
    const ca = setup({ shipping_address: { ...SHIPPING, country_code: "ca", province: "on" } })
    expect(await ca.call()).toMatchObject({ status: "refused", code: "non_us", required: true })
    const none = setup({ shipping_address: null })
    expect(await none.call()).toMatchObject({ status: "refused", code: "no_address" })
    expect(ca.client.createVerification).not.toHaveBeenCalled()
  })

  it("maps the engine's own US-only refusal to non_us", async () => {
    const t = setup()
    t.client.createVerification.mockRejectedValueOnce(
      new AgeCheckError("invalid_argument", "x", 400, "CreateVerification", "intended_ship_to.postal_code: AgeCheck verifies US addresses only")
    )
    expect(await t.call()).toMatchObject({ status: "refused", code: "non_us" })
  })

  it("answers not required for an exempt channel or a pickup cart, and drops a stale stamp", async () => {
    const t = setup({ sales_channel_id: "sc_wholesale", metadata: { agecheck_status: "held" } }, { options: { exemptSalesChannelIds: ["sc_wholesale"] } })
    expect(await t.call()).toMatchObject({ required: false, status: "none" })
    expect(t.carts.get("cart_01")!.metadata).toEqual({})
    const p = setup({ shipping_methods: [{ shipping_option_id: "so_pickup" }] })
    expect(await p.call()).toMatchObject({ required: false, status: "none", message: "Pickup orders are age-checked in store." })
  })

  it("after-payment mode stamps the cart and answers nothing to do before payment", async () => {
    const t = setup({}, { options: { mode: "after-payment" } })
    expect(await t.call()).toMatchObject({ required: false, status: "none", after_payment: true })
    expect(t.carts.get("cart_01")!.metadata).toEqual({ agecheck_status: "held" })
    expect(t.client.createVerification).not.toHaveBeenCalled()
  })

  it("rate limits starts per cart (10/h) and per IP (20/h), then answers unavailable rate_limited", async () => {
    const t = setup()
    for (let i = 0; i < 10; i++) expect((await t.call()).status).toBe("pending")
    expect(await t.call()).toMatchObject({ status: "unavailable", code: "rate_limited" })
    const u = setup({}, { options: { rateLimits: { startPerCart: 100, startPerIp: 2 } } })
    await u.call("start", null, "198.51.100.7")
    await u.call("start", null, "198.51.100.7")
    expect(await u.call("start", null, "198.51.100.7")).toMatchObject({ code: "rate_limited" })
  })

  it("fails closed: AgeCheck down or the key's mode unknown answers unavailable", async () => {
    const t = setup()
    t.client.createVerification.mockRejectedValueOnce(new AgeCheckError("unavailable", "down", 503, "CreateVerification"))
    expect(await t.call()).toMatchObject({ status: "unavailable" })
    const u = setup({}, { info: { start: null } })
    expect(await u.call()).toMatchObject({ status: "unavailable" })
    expect(u.client.createVerification).not.toHaveBeenCalled()
  })

  it("a test start key without allowTestKey refuses every start and alerts", async () => {
    const t = setup({}, { info: { start: { livemode: false, scopes: ["agecheck:verify"], originAllowed: true, minimumAge: 21, displayName: "", organizationId: "o" } } })
    expect(await t.call()).toMatchObject({ status: "unavailable", code: "test_mode" })
    expect(t.alerts().map((a) => a.reason)).toEqual(["test_mode_checkout"])
  })

  it("alerts and answers unavailable when no hosted link can be minted", async () => {
    const t = setup()
    t.client.createHostedSession.mockRejectedValueOnce(new AgeCheckError("invalid_argument", "return_url", 400, "CreateHostedSession"))
    t.client.createVerification.mockImplementationOnce(async () => ({ id: "acv_7", status: "VERIFICATION_STATUS_NEEDS_DOC", livemode: true }))
    t.all.set("acv_7", { id: "acv_7", state: "needs_doc" })
    expect(await t.call()).toMatchObject({ status: "unavailable" })
    expect(t.alerts().map((a) => a.reason)).toEqual(["hosted_session_failed"])
  })

  it("404 for an unknown cart; refused for a completed one", async () => {
    const t = setup()
    expect((await runStart({ container: t.container, deps: t.deps, cartId: "nope", action: "start", authCustomerId: null, ip: "x" })).httpStatus).toBe(404)
    const c = setup({ completed_at: "2026-11-25T00:00:00Z" })
    expect(await c.call()).toMatchObject({ status: "refused", code: "completed" })
  })
})

describe("refresh", () => {
  it("re-reads the row's verification: none before a start, pending, then passed once decided", async () => {
    const t = setup()
    expect(await t.call("refresh")).toEqual({ v: 1, required: true, status: "none" })
    await t.call("start")
    expect(await t.call("refresh")).toEqual({ v: 1, required: true, status: "pending" })
    t.all.get("acv_100")!.state = "passed"
    expect(await t.call("refresh")).toEqual({ v: 1, required: true, status: "passed" })
    expect([...t.rows.values()][0]).toMatchObject({ status: "passed" })
    expect(t.client.createVerification).toHaveBeenCalledTimes(1)
  })

  it("says ship_to_changed when the cart's address moved since the check", async () => {
    const t = setup()
    await t.call("start")
    t.carts.get("cart_01")!.shipping_address = { ...SHIPPING, address_1: "77 New Rd" }
    expect(await t.call("refresh")).toMatchObject({ status: "none", code: "ship_to_changed" })
  })
})
