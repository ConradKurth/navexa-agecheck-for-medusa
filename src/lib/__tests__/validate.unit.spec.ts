import { MedusaError } from "@medusajs/framework/utils"
import { shipToHash } from "../address"
import { AgeCheckError } from "../client"
import type { CartCheckRow } from "../deps"
import { agecheckValidateCompleteCart, decideCheckout, forgedCartKeys } from "../validate"
import { checkoutCart, fakeAgeCheck, fakeContainer, fakeDeps, LIVE_INFO, SHIP_TO, SHIPPING } from "./fake-agecheck"

// The validate hook's decision on the cart snapshot: forged keys, the stamp, the row for the
// snapshot's ship-to, and a GetVerification re-read (fulfilment key) that must answer PASSED with a
// clearing class, matching livemode, no order bound, and a pass under 24 hours old. Any lookup error
// refuses: never fail open.

const NOW = new Date("2026-11-25T12:00:00Z")
const row = (over: Partial<CartCheckRow> = {}): CartCheckRow => ({
  id: "accc_1",
  cart_id: "cart_01",
  ship_to_hash: shipToHash("cart_01", SHIP_TO),
  verification_id: "acv_1",
  status: "passed",
  pass_class: "PASS_CLASS_DOC_ONLY",
  livemode: true,
  start_count: 0,
  passed_at: new Date("2026-11-25T11:00:00Z"),
  ...over,
})
const stamped = (over = {}) => checkoutCart({ metadata: { agecheck_status: "held" }, ...over })

function setup(state: "passed" | "failed" | "needs_doc" = "passed", over: { rows?: CartCheckRow[]; options?: any; info?: any; v?: any } = {}) {
  const ac = fakeAgeCheck({ id: "acv_1", state, decidedAt: "2026-11-25T11:00:00Z", ...over.v })
  const { deps } = fakeDeps(ac.client, { rows: over.rows ?? [row()], options: over.options, info: over.info })
  const decide = (cart = stamped(), allPickup = false) => decideCheckout({ cart, deps, allPickup, now: NOW })
  return { ...ac, deps, decide }
}

describe("decideCheckout", () => {
  it("admits a fresh, live, clearing pass for the snapshot's ship-to", async () => {
    const t = setup()
    expect(await t.decide()).toEqual({ ok: true })
    expect(t.client.getVerification).toHaveBeenCalledWith("acv_1")
  })

  it("refuses forged keys whatever the mode (the order inherits cart metadata)", async () => {
    expect(forgedCartKeys({ agecheck_status: "cleared" })).toEqual(["agecheck_status"])
    expect(forgedCartKeys({ agecheck_status: "held", agecheck_verification_id: "acv_1" })).toEqual(["agecheck_verification_id"])
    expect(forgedCartKeys({ agecheck_status: "held", other: 1 })).toEqual([])
    const t = setup("passed", { options: { mode: "off" } })
    expect(await t.decide(stamped({ metadata: { agecheck_status: "held", agecheck_cleared_at: "x" } }))).toEqual({ ok: false, reason: "unverified" })
    expect(await t.decide(checkoutCart({ metadata: {} }))).toEqual({ ok: true })
  })

  it("refuses a cart claiming an exemptMetadata key (only cartless orders carry them)", async () => {
    const t = setup("passed", { options: { exemptMetadata: [{ key: "source", equals: "navexa" }] } })
    expect(await t.decide(stamped({ metadata: { agecheck_status: "held", source: "navexa" } }))).toEqual({ ok: false, reason: "unverified" })
    expect(await t.decide(stamped({ metadata: { agecheck_status: "held", source: "web" } }))).toEqual({ ok: true })
  })

  it("refuses without the stamp, without a row, and names a ship-to changed since the check", async () => {
    const t = setup()
    expect(await t.decide(checkoutCart({ metadata: {} }))).toEqual({ ok: false, reason: "unverified" })
    const none = setup("passed", { rows: [] })
    expect(await none.decide()).toEqual({ ok: false, reason: "unverified" })
    expect(await t.decide(stamped({ shipping_address: { ...SHIPPING, address_1: "9 Moved Ave" } }))).toEqual({ ok: false, reason: "ship_to_changed" })
  })

  it("refuses non-US and incomplete ship-tos", async () => {
    const t = setup()
    expect(await t.decide(stamped({ shipping_address: { ...SHIPPING, country_code: "gb" } }))).toEqual({ ok: false, reason: "non_us" })
    expect(await t.decide(stamped({ shipping_address: null }))).toEqual({ ok: false, reason: "no_address" })
  })

  it.each([
    ["failed", "failed", {}, "failed"],
    ["needs a document", "needs_doc", {}, "incomplete"],
    ["an unattested pass", "passed", { passClass: "PASS_CLASS_DB_UNATTESTED" }, "failed"],
    ["a test-mode pass under a live key", "passed", { livemode: false }, "unavailable"],
    ["a pass bound to an order already", "passed", { orderId: "order_9" }, "unverified"],
    ["a pass older than 24 hours", "passed", { decidedAt: "2026-11-24T11:00:00Z" }, "unverified"],
  ])("refuses %s", async (_label, state, v, reason) => {
    const t = setup(state as any, { v })
    expect(await t.decide()).toEqual({ ok: false, reason })
  })

  it("a test key refuses with test_mode unless allowTestKey", async () => {
    const testInfo = { ...LIVE_INFO, livemode: false }
    const t = setup("passed", { v: { livemode: false }, info: { fulfillment: testInfo } })
    expect(await t.decide()).toEqual({ ok: false, reason: "test_mode", alert: "test_mode_checkout" })
    const ok = setup("passed", { v: { livemode: false }, info: { fulfillment: testInfo }, options: { allowTestKey: true } })
    expect(await ok.decide()).toEqual({ ok: true })
  })

  it("fails closed: lookup error, unknown key mode", async () => {
    const t = setup()
    t.client.getVerification.mockRejectedValueOnce(new AgeCheckError("unavailable", "down", 503, "GetVerification"))
    expect(await t.decide()).toEqual({ ok: false, reason: "unavailable" })
    const u = setup("passed", { info: { fulfillment: null } })
    expect(await u.decide()).toEqual({ ok: false, reason: "unavailable" })
  })

  it("passes exempt carts (channel, pickup) and after-payment carts with a US ship-to, without calling AgeCheck", async () => {
    const t = setup("passed", { options: { exemptSalesChannelIds: ["sc_store"] } })
    expect(await t.decide(checkoutCart())).toEqual({ ok: true })
    const p = setup()
    expect(await p.decide(checkoutCart(), true)).toEqual({ ok: true })
    const a = setup("passed", { options: { mode: "after-payment" } })
    expect(await a.decide(checkoutCart())).toEqual({ ok: true })
    expect(await a.decide(checkoutCart({ shipping_address: { ...SHIPPING, country_code: "de" } }))).toEqual({ ok: false, reason: "non_us" })
    expect(a.client.getVerification).not.toHaveBeenCalled()
  })
})

describe("agecheckValidateCompleteCart (the hook handler)", () => {
  function hookEnv(state: "passed" | "failed" = "passed") {
    // The hook reads the real clock (no `now` to inject): a pass decided an hour ago, not on a fixed
    // date, or the 24-hour freshness rule refuses it once that date is a day old.
    const hourAgo = new Date(Date.now() - 3600e3)
    const t = setup(state, { rows: [row({ passed_at: hourAgo })], v: { decidedAt: hourAgo.toISOString() } })
    const env = fakeContainer()
    env.registry.navexa_agecheck = { deps: () => t.deps }
    return { ...t, ...env }
  }

  it("returns for an admitted cart and throws NOT_ALLOWED with the shopper's copy otherwise", async () => {
    const ok = hookEnv("passed")
    await expect(agecheckValidateCompleteCart({ input: { id: "cart_01" }, cart: stamped() }, { container: ok.container })).resolves.toBeUndefined()
    const no = hookEnv("failed")
    const err = await agecheckValidateCompleteCart({ input: { id: "cart_01" }, cart: stamped() }, { container: no.container }).catch((e) => e)
    expect(err).toBeInstanceOf(MedusaError)
    expect(err.type).toBe(MedusaError.Types.NOT_ALLOWED)
    expect(err.message).toBe("We couldn't verify your age with the details provided, so this order can't be placed.")
  })

  it("names the store's minimum age in the unverified copy", async () => {
    const t = hookEnv()
    const err = await agecheckValidateCompleteCart({ cart: checkoutCart({ metadata: {} }) }, { container: t.container }).catch((e) => e)
    expect(err.message).toBe("This order has not been age-verified. Please confirm you are 21 or older and try again.")
  })

  it("is a no-op on a repeat completion of a cart that already has its order", async () => {
    const t = hookEnv("failed")
    await expect(agecheckValidateCompleteCart({ cart: stamped({ completed_at: "2026-11-25T11:00:00Z" }) }, { container: t.container })).resolves.toBeUndefined()
    expect(t.client.getVerification).not.toHaveBeenCalled()
  })

  it("refuses (never fails open) when the plugin is not registered", async () => {
    const env = fakeContainer()
    const err = await agecheckValidateCompleteCart({ cart: stamped() }, { container: env.container }).catch((e) => e)
    expect(err.message).toMatch(/temporarily unavailable/)
  })
})
