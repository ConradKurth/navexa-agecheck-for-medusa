import { isUsAddress, sameResidence, shipToCanonical, shipToHash, shipToOf, toAgeCheckAddress } from "../address"
import { resolveOptions } from "../options"
import { evaluateRequirement, matchesExemptMetadata } from "../requirement"
import { passIsFresh, verificationVerdict } from "../verdict"
import { toUspsStateCode } from "../us-states"
import { LIVE_FULFIL, LIVE_START, SHIPPING } from "./fake-agecheck"

// Address normalization (Zavro's toAgeCheckAddress, byte-compatible), US-only, the requirement rules
// and the checkout verdict matrix.

describe("addresses", () => {
  it("normalizes a Medusa address as Zavro did (USPS region, upper-case country, line2 only when set)", () => {
    expect(toAgeCheckAddress(SHIPPING)).toEqual({ line1: "12 Main St", city: "Springfield", region: "CA", postalCode: "90210", country: "US" })
    expect(toAgeCheckAddress({ ...SHIPPING, province: "California", address_2: " Apt  4 " })).toMatchObject({ region: "CA", line2: "Apt 4" })
    expect(toAgeCheckAddress({ ...SHIPPING, country_code: "pr", province: "" })).toMatchObject({ country: "PR", region: "PR" })
  })

  it("reads USPS codes, ISO us- prefixes and full names", () => {
    expect(toUspsStateCode("us-ny")).toBe("NY")
    expect(toUspsStateCode("New  York")).toBe("NY")
    expect(toUspsStateCode("AE")).toBe("AE")
    expect(toUspsStateCode("Ontario")).toBeNull()
  })

  it("is US-only: the US, its territories and APO/FPO; never another country or a freely associated state", () => {
    const us = toAgeCheckAddress(SHIPPING)
    expect(isUsAddress(us)).toBe(true)
    expect(isUsAddress({ ...us, country: "GU", region: "GU" })).toBe(true)
    expect(isUsAddress({ ...us, region: "AE" })).toBe(true)
    expect(isUsAddress({ ...us, country: "CA" })).toBe(false)
    expect(isUsAddress({ ...us, region: "FM" })).toBe(false)
    expect(isUsAddress({ ...us, postalCode: "96941-1234" })).toBe(false)
  })

  it("needs every field AgeCheck requires", () => {
    expect(shipToOf(SHIPPING)).not.toBeNull()
    expect(shipToOf({ ...SHIPPING, city: " " })).toBeNull()
    expect(shipToOf(null)).toBeNull()
  })

  it("compares ship-tos as the engine does (case, whitespace; city and region left out) and hashes per cart", () => {
    const a = toAgeCheckAddress(SHIPPING)
    const b = { ...a, line1: "12  MAIN st", city: "Elsewhere", region: "NV" }
    expect(shipToCanonical(a)).toBe(shipToCanonical(b))
    expect(shipToHash("cart_1", a)).toBe(shipToHash("cart_1", b))
    expect(shipToHash("cart_1", a)).not.toBe(shipToHash("cart_2", a))
    expect(sameResidence(a, { ...a, postalCode: "90210-1234" })).toBe(true)
    expect(shipToCanonical(a)).not.toBe(shipToCanonical({ ...a, postalCode: "90210-1234" }))
  })
})

describe("evaluateRequirement", () => {
  const options = resolveOptions({
    startApiKey: LIVE_START,
    fulfillmentApiKey: LIVE_FULFIL,
    returnUrl: "https://shop.example/checkout",
    exemptSalesChannelIds: ["sc_wholesale"],
    exemptMetadata: [{ key: "source", equals: "navexa" }, { key: "shopify_order_id", present: true }],
  })
  const installed = new Date("2026-06-01T00:00:00Z")
  const order = (over: Record<string, unknown> = {}) => ({ kind: "order" as const, metadata: {}, sales_channel_id: "sc_store", cart_id: "cart_1", created_at: "2026-11-01T00:00:00Z", ...over })

  it("guards a storefront order and a cart", () => {
    expect(evaluateRequirement(order(), options, installed)).toEqual({ guarded: true, tracked: false, staffOrder: false })
    expect(evaluateRequirement({ kind: "cart", sales_channel_id: "sc_store" }, options, null).guarded).toBe(true)
  })

  it("exempts channels, metadata rules (orders only), pickup, and orders older than the install", () => {
    expect(evaluateRequirement(order({ sales_channel_id: "sc_wholesale" }), options, installed)).toEqual({ guarded: false, reason: "exempt_channel" })
    expect(evaluateRequirement(order({ cart_id: null, metadata: { source: "navexa" } }), options, installed)).toEqual({ guarded: false, reason: "exempt_metadata" })
    expect(evaluateRequirement(order({ cart_id: null, metadata: { shopify_order_id: "123" } }), options, installed)).toMatchObject({ reason: "exempt_metadata" })
    // A checkout order inherits shopper-editable cart metadata, so a rule never exempts it.
    expect(evaluateRequirement(order({ metadata: { source: "navexa" } }), options, installed).guarded).toBe(true)
    // Shopper-editable cart metadata never exempts a cart.
    expect(evaluateRequirement({ kind: "cart", metadata: { source: "navexa" } }, options, null).guarded).toBe(true)
    expect(evaluateRequirement(order({ allPickup: true }), options, installed)).toEqual({ guarded: false, reason: "pickup" })
    expect(evaluateRequirement(order({ allPickup: true }), { ...options, exemptPickup: false }, installed).guarded).toBe(true)
    expect(evaluateRequirement(order({ created_at: "2026-05-01T00:00:00Z" }), options, installed)).toEqual({ guarded: false, reason: "before_install" })
  })

  it("holds staff orders by default and exempts them with staffOrders exempt", () => {
    expect(evaluateRequirement(order({ cart_id: null }), options, installed)).toEqual({ guarded: true, tracked: false, staffOrder: true })
    expect(evaluateRequirement(order({ cart_id: null }), { ...options, staffOrders: "exempt" }, installed)).toEqual({ guarded: false, reason: "staff_order_exempt" })
  })

  it("mode off guards nothing new, but an order on the track stays guarded whatever the settings", () => {
    const off = { ...options, mode: "off" as const }
    expect(evaluateRequirement(order(), off, installed)).toEqual({ guarded: false, reason: "mode_off" })
    const tracked = order({ metadata: { agecheck_status: "held" }, sales_channel_id: "sc_wholesale", created_at: "2026-01-01T00:00:00Z" })
    expect(evaluateRequirement(tracked, off, installed)).toMatchObject({ guarded: true, tracked: true })
    expect(evaluateRequirement(order({ metadata: { agecheck_verification_id: "acv_1" }, allPickup: true }), options, installed).guarded).toBe(true)
  })

  it("matchesExemptMetadata compares values as strings and ignores empty values for present rules", () => {
    expect(matchesExemptMetadata({ n: 5 }, [{ key: "n", equals: "5" }])).toBe(true)
    expect(matchesExemptMetadata({ k: "" }, [{ key: "k", present: true }])).toBe(false)
  })
})

describe("verificationVerdict and freshness", () => {
  const live = { livemode: true }
  const test = { livemode: false }
  const passed = (over = {}) => ({ status: "VERIFICATION_STATUS_PASSED" as const, passClass: "PASS_CLASS_DOC_ONLY" as const, livemode: true, ...over })

  it.each([
    ["a live pass under a live key", passed(), live, false, "passed"],
    ["a data-verified pass", passed({ passClass: "PASS_CLASS_DATA_VERIFIED" }), live, false, "passed"],
    ["a reused pass", passed({ passClass: "PASS_CLASS_REUSED" }), live, false, "passed"],
    ["an unattested pass never clears", passed({ passClass: "PASS_CLASS_DB_UNATTESTED" }), live, false, "not_clearing"],
    ["a pass without a class", passed({ passClass: undefined }), live, false, "not_clearing"],
    ["a test pass under a live key", passed({ livemode: undefined }), live, false, "mode_mismatch"],
    ["a test pass under a test key without allowTestKey", passed({ livemode: undefined }), test, false, "test_mode"],
    ["a test pass under a test key with allowTestKey", passed({ livemode: undefined }), test, true, "passed"],
    ["an unknown key mode fails closed", passed(), null, false, "mode_unknown"],
    ["failed", { status: "VERIFICATION_STATUS_FAILED" as const }, live, false, "failed"],
    ["needs a document", { status: "VERIFICATION_STATUS_NEEDS_DOC" as const }, live, false, "pending"],
    ["awaiting identity", { status: "VERIFICATION_STATUS_AWAITING_IDENTITY" as const }, live, false, "pending"],
  ])("%s", (_label, v, info, allowTestKey, want) => {
    expect(verificationVerdict(v as any, info, allowTestKey)).toBe(want)
  })

  it("a pass is fresh for 24 hours after its decision, unless the engine's clearableUntil says otherwise", () => {
    const now = new Date("2026-11-25T12:00:00Z")
    expect(passIsFresh({ decidedAt: "2026-11-25T00:00:00Z" }, null, now)).toBe(true)
    expect(passIsFresh({ decidedAt: "2026-11-24T11:00:00Z" }, null, now)).toBe(false)
    expect(passIsFresh({}, "2026-11-25T10:00:00Z", now)).toBe(true)
    expect(passIsFresh({}, null, now)).toBe(false)
    expect(passIsFresh({ decidedAt: "2026-11-20T00:00:00Z", clearableUntil: "2026-11-26T00:00:00Z" }, null, now)).toBe(true)
    expect(passIsFresh({ decidedAt: "2026-11-25T11:00:00Z", clearableUntil: "2026-11-25T11:30:00Z" }, null, now)).toBe(false)
  })
})

describe("the cart stamp", () => {
  // Imported here so the stamp's merge-patch shape (Medusa's mergeMetadata deletes keys sent as "") is pinned.
  const { stampIsCurrent, stampPatch, stampedMetadata } = require("../cart-stamp") as typeof import("../cart-stamp")
  it("sets agecheck_status held and deletes every other agecheck_* key, leaving the shopper's keys", () => {
    const current = { gift: true, agecheck_verification_id: "acv_old", agecheck_identity_mac: "m" }
    expect(stampPatch(current, true)).toEqual({ agecheck_verification_id: "", agecheck_identity_mac: "", agecheck_status: "held" })
    expect(stampedMetadata(current, true)).toEqual({ gift: true, agecheck_status: "held" })
    expect(stampPatch({ agecheck_status: "held", gift: 1 }, false)).toEqual({ agecheck_status: "" })
  })
  it("is a no-op when the stamp is current (so the cart subscriber never loops)", () => {
    expect(stampIsCurrent({ agecheck_status: "held", gift: 1 }, true)).toBe(true)
    expect(stampIsCurrent({ agecheck_status: "held", agecheck_x: 1 }, true)).toBe(false)
    expect(stampIsCurrent({ gift: 1 }, false)).toBe(true)
  })
})
