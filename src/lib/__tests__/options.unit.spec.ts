import { AgeCheckOptionsError, allowsTestRelease, DEFAULT_RATE_LIMITS, orderReturnUrlFor, resolveOptions } from "../options"
import { LIVE_FULFIL, LIVE_START } from "./fake-agecheck"

// The plugin options are validated at boot (the module's loader), so a bad config fails before the
// first checkout. Defaults follow the brief's platform rulings.

const base = { startApiKey: LIVE_START, fulfillmentApiKey: LIVE_FULFIL, returnUrl: "https://shop.example/checkout?step=review" }

describe("resolveOptions", () => {
  it("fills in the defaults (platform rulings: staff orders hold, pickup exempt, failed check cancels)", () => {
    expect(resolveOptions(base)).toEqual({
      apiUrl: "https://verify.navexa.co",
      startApiKey: LIVE_START,
      fulfillmentApiKey: LIVE_FULFIL,
      webhookSecret: "",
      mode: "pre-payment",
      returnUrl: "https://shop.example/checkout?step=review",
      orderReturnUrl: "https://shop.example/",
      exemptSalesChannelIds: [],
      exemptMetadata: [],
      staffOrders: "hold",
      exemptPickup: true,
      deniedOrders: "cancel",
      emitOrderUpdated: false,
      holdCapture: false,
      emailLinks: true,
      clientIpHeader: "",
      rateLimits: DEFAULT_RATE_LIMITS,
      allowTestKey: false,
      allowTestRelease: false,
      timeoutMs: 5000,
    })
    expect(DEFAULT_RATE_LIMITS).toMatchObject({ startPerCart: 10, startPerIp: 20, startPerStore: 2000 })
  })

  it("requires both keys and the return URL unless mode is off", () => {
    expect(() => resolveOptions({})).toThrow(AgeCheckOptionsError)
    const err = (() => {
      try {
        resolveOptions({ mode: "after-payment" })
      } catch (e) {
        return e as Error
      }
    })()
    expect(err?.message).toMatch(/startApiKey: required/)
    expect(err?.message).toMatch(/fulfillmentApiKey: required/)
    expect(err?.message).toMatch(/returnUrl: required/)
    expect(resolveOptions({ mode: "off" }).mode).toBe("off")
  })

  it("refuses the same key twice, a non-key, a non-https return URL and unknown enum values", () => {
    expect(() => resolveOptions({ ...base, fulfillmentApiKey: LIVE_START })).toThrow(/two different keys/)
    expect(() => resolveOptions({ ...base, startApiKey: "sk_live_123" })).toThrow(/not an AgeCheck API key/)
    expect(() => resolveOptions({ ...base, returnUrl: "http://shop.example/checkout" })).toThrow(/returnUrl: must be https/)
    expect(() => resolveOptions({ ...base, mode: "enforce" })).toThrow(AgeCheckOptionsError)
    expect(() => resolveOptions({ ...base, staffOrders: "skip" })).toThrow(AgeCheckOptionsError)
    expect(() => resolveOptions({ ...base, rateLimits: { startPerCart: 0 } })).toThrow(AgeCheckOptionsError)
    expect(() => resolveOptions({ ...base, exemptMetadata: [{ key: "source" }] })).toThrow(AgeCheckOptionsError)
  })

  it("accepts http on localhost, an in-cluster engine URL, and unknown extra keys", () => {
    const o = resolveOptions({ ...base, returnUrl: "http://localhost:8000/checkout", apiUrl: "http://agecheck.tax.svc.cluster.local/", somethingElse: 1 })
    expect(o.returnUrl).toBe("http://localhost:8000/checkout")
    expect(o.apiUrl).toBe("http://agecheck.tax.svc.cluster.local")
  })

  it("takes Zavro's config: exemptions, staff orders exempt, order.updated", () => {
    const o = resolveOptions({
      ...base,
      exemptSalesChannelIds: ["sc_wholesale", "sc_handoff"],
      exemptMetadata: [{ key: "source", equals: "navexa" }, { key: "shopify_order_id", present: true }],
      staffOrders: "exempt",
      emitOrderUpdated: true,
      rateLimits: { startPerIp: 5 },
      clientIpHeader: "CF-Connecting-IP",
    })
    expect(o.exemptMetadata).toHaveLength(2)
    expect(o.rateLimits).toEqual({ ...DEFAULT_RATE_LIMITS, startPerIp: 5 })
    expect(o.clientIpHeader).toBe("cf-connecting-ip")
  })

  it("substitutes {order_id} in orderReturnUrl", () => {
    const o = resolveOptions({ ...base, orderReturnUrl: "https://shop.example/account/orders/{order_id}" })
    expect(orderReturnUrlFor(o, "order_01")).toBe("https://shop.example/account/orders/order_01")
  })

  it("never allows a test release in production", () => {
    expect(allowsTestRelease({ allowTestRelease: true }, "development")).toBe(true)
    expect(allowsTestRelease({ allowTestRelease: true }, "production")).toBe(false)
    expect(allowsTestRelease({ allowTestRelease: false }, "development")).toBe(false)
  })
})
