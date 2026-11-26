const cancelRun = jest.fn(async () => ({}))
jest.mock("@medusajs/medusa/core-flows", () => ({ cancelOrderWorkflow: jest.fn(() => ({ run: cancelRun })) }))

import { createHmac } from "crypto"
import { POST } from "../../api/webhooks/agecheck/route"
import { agecheckSignatureProblem, agecheckSignatureV2, agecheckWebhookDedupeKey, classifyAgecheckWebhook } from "../webhook"
import { checkoutOrder, fakeAgeCheck, fakeContainer, fakeDeps, SHIPPING } from "./fake-agecheck"
import { toAgeCheckAddress } from "../address"

// Ported from Zavro lib/agecheck/__tests__/webhook.unit.spec.ts (main 8037201). The AgeCheck webhook
// only re-drives the order: a signed passed or failed delivery asks GetClearance (whose answer
// carries livemode, so a failed check may cancel the order only on a live answer), the hold alert is
// recorded once. Only the timestamped V2 signature is accepted, within 5 minutes, and a handled
// delivery is remembered by its signed id. Plugin changes: the secret is an option, and events are
// agecheck.order_status_changed (core order.updated only with emitOrderUpdated).

const SECRET = "3f9c0e8a7b6d5c4e3f2a1b0c9d8e7f6a"

const passed = (over: Record<string, unknown> = {}) => ({
  event_id: "acve_1",
  organization_id: "org_1",
  verification_id: "acv_1",
  state: "passed",
  pass_class: "db_verified",
  policy_version: "v1",
  order_external_id: "order_01",
  occurred_at: "2026-09-01T00:00:00.000000Z",
  ...over,
})

const nowSeconds = () => String(Math.floor(Date.now() / 1000))

/** tax's v1 header: the body alone, no time. Sent alongside V2, never accepted on its own. */
const v1Signature = (body: Buffer | string, secret: string) => createHmac("sha256", secret).update(body).digest("hex")

function deliver(container: unknown, body: unknown, headers: Record<string, string | undefined> = {}) {
  const raw = Buffer.from(typeof body === "string" ? body : JSON.stringify(body))
  const ts = "x-webhook-timestamp" in headers ? headers["x-webhook-timestamp"] : nowSeconds()
  const sig = "x-webhook-signature-v2" in headers ? headers["x-webhook-signature-v2"] : agecheckSignatureV2(ts ?? "", raw, SECRET)
  const req = {
    scope: container,
    rawBody: raw,
    headers: {
      "x-webhook-event-id": "whd_1",
      "x-webhook-signature": v1Signature(raw, SECRET),
      ...headers,
      "x-webhook-timestamp": ts,
      "x-webhook-signature-v2": sig,
    },
  }
  const res: any = { statusCode: 200, body: undefined }
  res.status = jest.fn((c: number) => ((res.statusCode = c), res))
  res.json = jest.fn((b: unknown) => ((res.body = b), res))
  return POST(req as any, res).then(() => res)
}

function setup(state: Parameters<typeof fakeAgeCheck>[0]["state"] = "passed", metadata: Record<string, unknown> = {}, options: Record<string, unknown> = {}) {
  const shipTo = JSON.stringify(toAgeCheckAddress(SHIPPING))
  const ac = fakeAgeCheck({ id: "acv_1", state, orderId: "order_01", shipTo })
  const env = fakeContainer([checkoutOrder({ agecheck_verification_id: "acv_1", agecheck_attached_at: "2026-10-18T11:00:00Z", ...metadata })])
  const { deps, settings } = fakeDeps(ac.client, { options: { webhookSecret: SECRET, ...options } })
  env.registry.navexa_agecheck = { deps: () => deps }
  // The cancel-order workflow cancels the order for real.
  cancelRun.mockImplementation((async ({ input }: { input: { order_id: string } }) => {
    env.db.get(input.order_id)!.status = "canceled"
  }) as any)
  const statusEvents = () => env.events.filter((e) => e.name !== "agecheck.alert")
  return { ...ac, ...env, deps, settings, statusEvents, meta: () => env.db.get("order_01")!.metadata! }
}

beforeEach(() => cancelRun.mockClear())

describe("agecheckSignatureProblem (X-Webhook-Signature-V2)", () => {
  const body = '{"state":"passed"}'
  const NOW = 1_800_000_000_000
  const ts = String(NOW / 1000)

  it("is lowercase hex HMAC-SHA256 of timestamp + \".\" + raw body, keyed with the secret as text", () => {
    const expected = createHmac("sha256", Buffer.from(SECRET, "utf8")).update(`${ts}.${body}`).digest("hex")
    expect(agecheckSignatureV2(ts, body, SECRET)).toBe(expected)
    expect(agecheckSignatureProblem(body, ts, expected, SECRET, NOW)).toBeNull()
    expect(agecheckSignatureProblem(Buffer.from(body), ts, expected.toUpperCase(), SECRET, NOW)).toBeNull()
    expect(agecheckSignatureProblem(body + " ", ts, expected, SECRET, NOW)).toBe("mismatch")
    expect(agecheckSignatureProblem(body, ts, expected.slice(0, 10), SECRET, NOW)).toBe("mismatch")
    expect(agecheckSignatureProblem(body, ts, expected, "other", NOW)).toBe("mismatch")
  })

  it("accepts a timestamp up to 5 minutes either side of this clock, and no further", () => {
    for (const skew of [-300, 300]) {
      const t = String(NOW / 1000 + skew)
      expect(agecheckSignatureProblem(body, t, agecheckSignatureV2(t, body, SECRET), SECRET, NOW)).toBeNull()
    }
    for (const skew of [-301, 301, -86400]) {
      const t = String(NOW / 1000 + skew)
      expect(agecheckSignatureProblem(body, t, agecheckSignatureV2(t, body, SECRET), SECRET, NOW)).toBe("stale")
    }
  })

  it("a re-dated replay fails: the timestamp is signed", () => {
    const old = String(NOW / 1000 - 3600)
    expect(agecheckSignatureProblem(body, ts, agecheckSignatureV2(old, body, SECRET), SECRET, NOW)).toBe("mismatch")
  })

  it("refuses a missing or malformed timestamp or signature, the v1 signature, and an unset secret", () => {
    const good = agecheckSignatureV2(ts, body, SECRET)
    expect(agecheckSignatureProblem(body, undefined, good, SECRET, NOW)).toBe("unsigned")
    expect(agecheckSignatureProblem(body, ts, undefined, SECRET, NOW)).toBe("unsigned")
    expect(agecheckSignatureProblem(body, ` ${ts}`, good, SECRET, NOW)).toBe("unsigned")
    expect(agecheckSignatureProblem(body, `${ts}.5`, good, SECRET, NOW)).toBe("unsigned")
    expect(agecheckSignatureProblem(body, [ts], good, SECRET, NOW)).toBe("unsigned")
    expect(agecheckSignatureProblem(body, ts, v1Signature(body, SECRET), SECRET, NOW)).toBe("mismatch")
    expect(agecheckSignatureProblem(body, ts, good, "", NOW)).toBe("unsigned")
  })
})

describe("agecheckWebhookDedupeKey", () => {
  it("is the signed event_id of a transition, and the verification of a hold alert", () => {
    expect(agecheckWebhookDedupeKey(passed())).toBe("agecheck:webhook:acve_1")
    expect(agecheckWebhookDedupeKey({ event: "verification.hold_stale", verification_id: "acv_1", event_id: "x" })).toBe(
      "agecheck:webhook:hold_stale:acv_1"
    )
    expect(agecheckWebhookDedupeKey(passed({ event_id: undefined }))).toBeNull()
    expect(agecheckWebhookDedupeKey(passed({ event_id: "../../" }))).toBeNull()
    expect(agecheckWebhookDedupeKey(null)).toBeNull()
  })
})

describe("classifyAgecheckWebhook", () => {
  it("maps tax's payloads", () => {
    expect(classifyAgecheckWebhook(passed())).toEqual({ kind: "release", orderId: "order_01", verificationId: "acv_1" })
    expect(classifyAgecheckWebhook(passed({ state: "failed" }))).toMatchObject({ kind: "deny", orderId: "order_01" })
    expect(classifyAgecheckWebhook(passed({ order_external_id: undefined }))).toMatchObject({ kind: "ignore" })
    expect(classifyAgecheckWebhook(passed({ state: "needs_doc" }))).toMatchObject({ kind: "ignore" })
    expect(
      classifyAgecheckWebhook({ event: "verification.hold_stale", verification_id: "acv_1", order_external_id: "order_01", state: "held", pending_hours: 49 })
    ).toEqual({ kind: "hold_stale", orderId: "order_01", verificationId: "acv_1", pendingHours: 49 })
    // A hold alert carries the verification's state too: `event` decides, not `state`.
    expect(classifyAgecheckWebhook({ event: "verification.something", state: "passed", verification_id: "acv_1", order_external_id: "order_01" })).toMatchObject({ kind: "ignore" })
    expect(classifyAgecheckWebhook(null)).toMatchObject({ kind: "ignore" })
  })
})

describe("POST /webhooks/agecheck", () => {
  it("a valid passed delivery releases the order, even with an old occurred_at", async () => {
    const t = setup("passed")
    const res = await deliver(t.container, passed())
    expect(res.statusCode).toBe(200)
    expect(t.client.getClearance).toHaveBeenCalledTimes(1)
    expect(t.meta()).toMatchObject({ agecheck_status: "cleared", on_hold: true })
    expect(t.statusEvents()).toEqual([{ name: "agecheck.order_status_changed", data: { order_id: "order_01", status: "cleared", reason: null } }])
    expect(t.settings.get("last_webhook_at")).toEqual(expect.any(String))
  })

  it("the same X-Webhook-Event-Id twice: 200 both times, and the second asks nothing and writes nothing", async () => {
    const t = setup("passed")
    expect((await deliver(t.container, passed())).statusCode).toBe(200)
    const writes = t.writes.length
    expect((await deliver(t.container, passed())).statusCode).toBe(200)
    expect(t.client.getClearance).toHaveBeenCalledTimes(1)
    expect(t.writes).toHaveLength(writes)
    expect(t.statusEvents()).toHaveLength(1)
  })

  it.each([
    ["tampered body", (raw: string) => ({ body: raw.replace("order_01", "order_02"), headers: { "x-webhook-signature-v2": agecheckSignatureV2(nowSeconds(), raw, SECRET) } })],
    ["unsigned", (raw: string) => ({ body: raw, headers: { "x-webhook-signature-v2": undefined } })],
    ["no timestamp", (raw: string) => ({ body: raw, headers: { "x-webhook-timestamp": undefined } })],
    ["signed with another secret", (raw: string) => ({ body: raw, headers: { "x-webhook-signature-v2": agecheckSignatureV2(nowSeconds(), raw, "other") } })],
    ["v1 only (a valid body signature, no V2)", (raw: string) => ({ body: raw, headers: { "x-webhook-signature": v1Signature(raw, SECRET), "x-webhook-signature-v2": undefined } })],
    [
      "a captured delivery replayed after the window",
      (raw: string) => {
        const old = String(Math.floor(Date.now() / 1000) - 600)
        return { body: raw, headers: { "x-webhook-timestamp": old, "x-webhook-signature-v2": agecheckSignatureV2(old, raw, SECRET) } }
      },
    ],
  ])("%s: 401 and nothing happens", async (_label, make) => {
    const t = setup("passed")
    const { body, headers } = make(JSON.stringify(passed()))
    const res = await deliver(t.container, body, headers)
    expect(res.statusCode).toBe(401)
    expect(t.graph).not.toHaveBeenCalled()
    expect(t.client.getClearance).not.toHaveBeenCalled()
  })

  it("503 while the webhookSecret option is unset", async () => {
    const t = setup("passed", {}, { webhookSecret: "" })
    const res = await deliver(t.container, passed())
    expect(res.statusCode).toBe(503)
    expect(t.graph).not.toHaveBeenCalled()
  })

  it("a failed delivery asks GetClearance, records denied, cancels on the live answer, and never overwrites cleared", async () => {
    const t = setup("failed")
    expect((await deliver(t.container, passed({ state: "failed" }))).statusCode).toBe(200)
    expect(t.meta()).toMatchObject({ agecheck_status: "denied", agecheck_reason: "not_verified", agecheck_denial: "canceled", on_hold: true })
    expect(t.client.getClearance).toHaveBeenCalledTimes(1)
    expect(cancelRun).toHaveBeenCalledTimes(1)
    // A re-delivery of the same event changes nothing: the order is canceled now.
    const writes = t.writes.length
    expect((await deliver(t.container, passed({ state: "failed" }))).statusCode).toBe(200)
    expect(t.writes).toHaveLength(writes)
    expect(t.statusEvents()).toHaveLength(1)
    expect(cancelRun).toHaveBeenCalledTimes(1)

    const c = setup("passed", { agecheck_status: "cleared", agecheck_cleared_at: "2026-10-18T11:30:00.000Z" })
    expect((await deliver(c.container, passed({ state: "failed" }))).statusCode).toBe(200)
    expect(c.meta().agecheck_status).toBe("cleared")
    expect(c.writes).toEqual([])
  })

  it("a hold alert stamps agecheck_hold_stale_at once", async () => {
    const t = setup("doc_pending")
    const alert = { event: "verification.hold_stale", organization_id: "org_1", verification_id: "acv_1", order_external_id: "order_01", state: "doc_pending", pending_hours: 49, occurred_at: "2026-10-18T00:00:00Z" }
    expect((await deliver(t.container, alert)).statusCode).toBe(200)
    expect((await deliver(t.container, alert)).statusCode).toBe(200)
    expect(typeof t.meta().agecheck_hold_stale_at).toBe("string")
    expect(t.writes).toHaveLength(1)
    expect(t.meta().agecheck_status).toBe("held")
  })

  it("unknown, unbound and other-verification deliveries are 200 no-ops", async () => {
    const t = setup("passed")
    for (const body of [passed({ state: "needs_doc" }), passed({ order_external_id: undefined }), passed({ verification_id: "acv_other" }), { event: "verification.new_thing" }]) {
      expect((await deliver(t.container, body)).statusCode).toBe(200)
    }
    expect(t.client.getClearance).not.toHaveBeenCalled()
    expect(t.writes).toEqual([])
  })

  it("an order AgeCheck does not hold (exempt) is untouched", async () => {
    const t = setup("passed", { source: "navexa", agecheck_status: undefined, agecheck_verification_id: undefined, agecheck_attached_at: undefined }, {
      exemptMetadata: [{ key: "source", equals: "navexa" }],
    })
    t.db.get("order_01")!.cart = null
    expect((await deliver(t.container, passed())).statusCode).toBe(200)
    expect(t.client.getClearance).not.toHaveBeenCalled()
    expect(t.writes).toEqual([])
  })

  it.each(["off", "after-payment"])("mode %s: an order already held is still released", async (mode) => {
    const t = setup("passed", {}, { mode })
    expect((await deliver(t.container, passed())).statusCode).toBe(200)
    expect(t.meta().agecheck_status).toBe("cleared")
  })

  it("mode off: an order without agecheck_status is acknowledged and left alone", async () => {
    const t = setup("passed", { agecheck_status: undefined, agecheck_verification_id: undefined }, { mode: "off" })
    expect((await deliver(t.container, passed())).statusCode).toBe(200)
    expect(t.client.getClearance).not.toHaveBeenCalled()
    expect(t.writes).toEqual([])
  })

  it("a canceled order is acknowledged and nothing is recorded", async () => {
    const t = setup("failed")
    t.db.get("order_01")!.status = "canceled"
    expect((await deliver(t.container, passed({ state: "failed" }))).statusCode).toBe(200)
    expect(t.writes).toEqual([])
  })

  it("AgeCheck unreachable: 503 so tax re-delivers, order still held", async () => {
    const t = setup("passed")
    t.client.getClearance.mockRejectedValue(Object.assign(new Error("down"), { code: "unavailable" }))
    const res = await deliver(t.container, passed())
    expect(res.statusCode).toBe(503)
    expect(t.meta().agecheck_status).toBe("held")
  })

  describe("replay guard (the cache module)", () => {
    function withCache(t: ReturnType<typeof setup>) {
      const store = new Map<string, unknown>()
      const cache = {
        get: jest.fn(async (k: string) => store.get(k)),
        set: jest.fn(async (k: string, v: unknown, _ttl?: number) => void store.set(k, v)),
      }
      t.registry.cache = cache
      return cache
    }

    it("remembers a handled delivery for twice the window, and a replay inside it asks and writes nothing", async () => {
      const t = setup("passed")
      const cache = withCache(t)
      const ts = nowSeconds()
      const raw = JSON.stringify(passed())
      const headers = { "x-webhook-timestamp": ts, "x-webhook-signature-v2": agecheckSignatureV2(ts, raw, SECRET) }
      expect((await deliver(t.container, raw, headers)).statusCode).toBe(200)
      expect(cache.set).toHaveBeenCalledWith("agecheck:webhook:acve_1", 1, 600)
      const writes = t.writes.length
      const events = t.events.length
      // The same captured request, and the event re-sent with a new delivery id: both deduped.
      expect((await deliver(t.container, raw, headers)).statusCode).toBe(200)
      expect((await deliver(t.container, raw, { "x-webhook-event-id": "whd_other" })).statusCode).toBe(200)
      expect(t.client.getClearance).toHaveBeenCalledTimes(1)
      expect(t.writes).toHaveLength(writes)
      expect(t.events).toHaveLength(events)
    })

    it("a delivery that failed (503) is not remembered, so tax's retry is handled", async () => {
      const t = setup("passed")
      const cache = withCache(t)
      t.client.getClearance.mockRejectedValueOnce(Object.assign(new Error("down"), { code: "unavailable" }))
      expect((await deliver(t.container, passed())).statusCode).toBe(503)
      expect(cache.set).not.toHaveBeenCalled()
      expect((await deliver(t.container, passed())).statusCode).toBe(200)
      expect(t.meta().agecheck_status).toBe("cleared")
    })

    it("a cache that fails or hangs is no replay guard, and the delivery is still handled", async () => {
      const t = setup("passed")
      const cache = withCache(t)
      cache.get.mockRejectedValue(new Error("redis down"))
      cache.set.mockReturnValue(new Promise(() => {}) as any)
      expect((await deliver(t.container, passed())).statusCode).toBe(200)
      expect(t.meta().agecheck_status).toBe("cleared")
    })
  })

  it("unparseable signed body: 400", async () => {
    const t = setup("passed")
    expect((await deliver(t.container, "{not json")).statusCode).toBe(400)
  })
})
