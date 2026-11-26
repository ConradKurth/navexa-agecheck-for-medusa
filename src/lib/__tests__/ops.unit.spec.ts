import { AgeCheckError } from "../client"
import { EXPIRED_ORDERS_SQL, HELD_ORDERS_SQL, reportShippedOrders, SHIPPED_ORDERS_SQL, sweepHeldOrders, UNTRACKED_ORDERS_SQL } from "../jobs"
import { BLOCK_TTL_MS, linkRefusal, LINK_BLOCK_SETTING, storeBlock } from "../links"
import { AGECHECK_REVIEW_REASONS } from "../release"
import { reportOrderShipment } from "../shipment"
import { statusProblems } from "../status"
import { agecheckSummary, unverifiedStaffOrder } from "../summary"
import { checkoutOrder, fakeAgeCheck, fakeContainer, fakeDeps, LIVE_INFO, SHIP_TO } from "./fake-agecheck"

// Links refusal mapping and the store-wide block, the summary and status page, shipment reporting,
// and the two jobs (sweep SQL selection, report pacing and RESOURCE_EXHAUSTED stop).

/** A cleared order's keys as the release run writes them. */
const CLEARED = { agecheck_status: "cleared", agecheck_verification_id: "acv_1", agecheck_cleared_at: "2026-11-25T07:00:00.000Z" }

describe("linkRefusal (port of the Woo EngineLinkSender::refusal)", () => {
  const err = (code: any, msg = "") => new AgeCheckError(code, msg, 400, "SendVerificationLink", msg)
  it.each([
    [err("failed_precondition", "agecheck: verification links are not enabled"), "links_off"],
    [err("failed_precondition", "agecheck: set the store's display name in the AgeCheck settings"), "no_display_name"],
    [err("failed_precondition", "agecheck: the verification has no email to send the link to"), "no_email"],
    [err("failed_precondition", "a verification link needs a verification waiting on the shopper, with the document name check"), "not_allowed"],
    [err("failed_precondition", "live mode paused"), "refused"],
    [err("unimplemented"), "unavailable"],
    [err("resource_exhausted", "too many verification links sent for this verification"), "limited"],
    [err("resource_exhausted", "rate limited"), null],
    [err("invalid_argument", "return_url"), "refused"],
    [err("unavailable", "down"), null],
    [new Error("not an AgeCheck error"), null],
  ])("%#", (e, want) => {
    expect(linkRefusal(e)).toBe(want)
  })

  it("a store-wide block stands for an hour; a display name set since lifts no_display_name", async () => {
    const { deps, settings } = fakeDeps(fakeAgeCheck().client)
    const now = Date.now()
    settings.set(LINK_BLOCK_SETTING, `links_off@${now - 1000}`)
    expect(await storeBlock(deps, now)).toBe("links_off")
    settings.set(LINK_BLOCK_SETTING, `links_off@${now - BLOCK_TTL_MS - 1}`)
    expect(await storeBlock(deps, now)).toBe("")
    settings.set(LINK_BLOCK_SETTING, `no_display_name@${now - 1000}`)
    expect(await storeBlock(deps, now)).toBe("")
  })
})

describe("agecheckSummary", () => {
  it("summarizes a held order (ids, statuses, reasons, timestamps; never the clearance or link key)", () => {
    const order = checkoutOrder({ agecheck_verification_id: "acv_1", agecheck_reason: "no_ship_to", agecheck_clearance_key: "clr:secret", agecheck_link_key: "vl:secret" })
    const s = agecheckSummary(order, { guarded: true, tracked: true, staffOrder: false }, { mode: "pre-payment" }, false)!
    expect(s).toMatchObject({ guarded: true, status: "held", reason: "no_ship_to", verification_id: "acv_1", retry: { allowed: true, refusal: null } })
    expect(JSON.stringify(s)).not.toContain("secret")
  })

  it("is null for an exempt order AgeCheck never touched; reports a guarded order without keys as held", () => {
    expect(agecheckSummary({ metadata: {} }, { guarded: false, reason: "exempt_channel" }, { mode: "pre-payment" }, false)).toBeNull()
    expect(agecheckSummary({ metadata: {} }, { guarded: true, tracked: false, staffOrder: true }, { mode: "pre-payment" }, false)!.status).toBe("held")
  })

  it("reads a cleared order as the fulfilment block does: a bare cleared AgeCheck never recorded is held and retryable", () => {
    const guarded = { guarded: true as const, tracked: true, staffOrder: false }
    expect(agecheckSummary({ metadata: CLEARED }, guarded, { mode: "pre-payment" }, false)).toMatchObject({ status: "cleared", retry: { allowed: false, refusal: "cleared" } })
    expect(agecheckSummary({ metadata: { agecheck_status: "cleared" } }, guarded, { mode: "pre-payment" }, false)).toMatchObject({
      status: "held",
      retry: { allowed: true, refusal: null },
    })
  })

  it("hides Resend while AgeCheck sends no emails and the plugin still asks again on its own", () => {
    const guarded = { guarded: true as const, tracked: true, staffOrder: false }
    const held = (extra: Record<string, unknown>) => ({ metadata: { agecheck_status: "held", agecheck_verification_id: "acv_1", agecheck_bound_by: "order", ...extra } })
    const link = (extra: Record<string, unknown>, canResend = true) => agecheckSummary(held(extra), guarded, { mode: "pre-payment" }, canResend)!.link
    expect(link({ agecheck_link_state: "sent" })).toMatchObject({ can_resend: true, asks_again: false })
    expect(link({ agecheck_link_state: "no_display_name" })).toMatchObject({ can_resend: true, asks_again: false })
    expect(link({})).toMatchObject({ can_resend: true, asks_again: false })
    for (const state of ["links_off", "unavailable"]) {
      expect(link({ agecheck_link_state: state })).toMatchObject({ state, can_resend: false, asks_again: true })
      // Once the sweep stops re-checking the order, staff's resend is the only way left.
      expect(link({ agecheck_link_state: state, agecheck_sweep_expired_at: "2026-11-01T00:00:00Z" })).toMatchObject({ can_resend: true, asks_again: false })
      expect(link({ agecheck_link_state: state }, false)).toMatchObject({ can_resend: false, asks_again: false })
    }
  })

  it("flags a staff order the merchant exempted, never another", () => {
    expect(unverifiedStaffOrder({ metadata: {}, cart: null }, { guarded: false, reason: "staff_order_exempt" })).toBe(true)
    expect(unverifiedStaffOrder({ metadata: {}, cart: { id: "c" } }, { guarded: false, reason: "staff_order_exempt" })).toBe(false)
    expect(unverifiedStaffOrder({ metadata: {}, cart: null }, { guarded: true, tracked: false, staffOrder: true })).toBe(false)
  })
})

describe("statusProblems (the settings page checks)", () => {
  const k = (info: any) => ({ configured: true, reachable: !!info, info })
  const start = { ...LIVE_INFO, scopes: ["agecheck:verify"] }
  const fulfil = { ...LIVE_INFO, scopes: ["agecheck:clearance", "agecheck:verify"] }
  it("is clean for two live keys of one org with the right scopes", () => {
    expect(statusProblems({ start: k(start), fulfillment: k(fulfil), webhookSecret: true, mode: "pre-payment", linkBlock: "" })).toEqual([])
  })
  it("names every problem", () => {
    const p = statusProblems({
      start: k({ ...start, scopes: ["agecheck:clearance", "agecheck:verify"], organizationId: "org_2", livemode: false }),
      fulfillment: k({ ...fulfil, scopes: ["agecheck:verify"], originAllowed: false }),
      webhookSecret: false,
      mode: "pre-payment",
      linkBlock: "links_off",
    })
    expect(p).toEqual([
      "start_key_has_clearance",
      "fulfillment_key_lacks_scopes",
      "keys_different_orgs",
      "keys_different_modes",
      "return_origin_not_allowed",
      "test_mode",
      "no_webhook_secret",
      "links_blocked",
    ])
    expect(statusProblems({ start: { configured: false, reachable: false, info: null }, fulfillment: k(null), webhookSecret: true, mode: "x", linkBlock: "" })).toEqual([
      "start_key_missing",
      "fulfillment_key_unreachable",
    ])
  })
})

/** fakeContainer plus fulfillments on the order query. */
function shipped(orders: any[]) {
  const e = fakeContainer(orders)
  return e
}

describe("reportOrderShipment", () => {
  it("reports a cleared order once, at its first live shipped_at, and stamps the ack", async () => {
    const ac = fakeAgeCheck()
    const e = shipped([
      checkoutOrder(
        CLEARED,
        { fulfillments: [{ shipped_at: "2026-11-25T09:00:00Z" }, { shipped_at: "2026-11-25T08:00:00Z", canceled_at: "x" }, { shipped_at: "2026-11-25T10:00:00Z" }] } as any
      ),
    ])
    const { deps } = fakeDeps(ac.client)
    expect(await reportOrderShipment(e.container, "order_01", "t", { deps })).toBe("reported")
    expect(ac.shipments).toEqual([{ orderExternalId: "order_01", shippedAt: new Date("2026-11-25T09:00:00Z") }])
    expect(e.db.get("order_01")!.metadata!.agecheck_shipment_reported_at).toEqual(expect.any(String))
    expect(await reportOrderShipment(e.container, "order_01", "t", { deps })).toBe("already_reported")
    expect(e.alerts()).toEqual([])
  })

  it("an uncleared shipment (around the guard) is stamped, alerted, and still reported so the engine flags it", async () => {
    const ac = fakeAgeCheck()
    const e = shipped([checkoutOrder()])
    const { deps } = fakeDeps(ac.client)
    expect(await reportOrderShipment(e.container, "order_01", "t", { deps })).toBe("reported")
    expect(e.db.get("order_01")!.metadata!.agecheck_shipped_uncleared_at).toEqual(expect.any(String))
    expect(e.alerts().map((a) => a.reason)).toEqual(["shipped_uncleared"])
    expect(ac.shipments).toHaveLength(1)
    // A bare "cleared" AgeCheck never wrote counts as uncleared too.
    const bare = shipped([checkoutOrder({ agecheck_status: "cleared" })])
    await reportOrderShipment(bare.container, "order_01", "t", { deps })
    expect(bare.alerts().map((a) => a.reason)).toEqual(["shipped_uncleared"])
  })

  it("skips exempt orders; a failure alerts and rethrows", async () => {
    const ac = fakeAgeCheck()
    const e = shipped([checkoutOrder({}, { metadata: {}, sales_channel_id: "sc_x" })])
    expect(await reportOrderShipment(e.container, "order_01", "t", { deps: fakeDeps(ac.client, { options: { exemptSalesChannelIds: ["sc_x"] } }).deps })).toBe("skipped")
    const f = shipped([checkoutOrder(CLEARED)])
    ac.client.reportShipment.mockRejectedValueOnce(new AgeCheckError("unavailable", "down", 503, "ReportShipment"))
    await expect(reportOrderShipment(f.container, "order_01", "t", { deps: fakeDeps(ac.client).deps })).rejects.toThrow("down")
    expect(f.alerts().map((a) => a.reason)).toEqual(["report_shipment_failed"])
  })
})

describe("jobs", () => {
  it("the sweep selects held/pending orders not parked for review, inside the lookback, and expires older ones", async () => {
    const ac = fakeAgeCheck({ id: "acv_1", state: "passed", orderId: "order_01", shipTo: JSON.stringify(SHIP_TO) })
    const e = fakeContainer([
      checkoutOrder({ agecheck_verification_id: "acv_1", agecheck_attached_at: "x" }),
      checkoutOrder({}, { id: "order_old", created_at: "2026-10-01T00:00:00Z" }),
    ])
    const { deps } = fakeDeps(ac.client)
    const pg = {
      raw: jest.fn(async (sql: string, bindings: unknown[]) => {
        if (sql === HELD_ORDERS_SQL) return { rows: [{ id: "order_01" }] }
        if (sql === EXPIRED_ORDERS_SQL) return { rows: [{ id: "order_old" }] }
        if (sql === UNTRACKED_ORDERS_SQL) return { rows: [] }
        throw new Error("unexpected sql")
      }),
    }
    const now = new Date("2026-11-25T12:00:00Z")
    const counts = await sweepHeldOrders(e.container, deps, pg, now)
    expect(counts).toMatchObject({ scanned: 1, cleared: 1, expired: 1, error: 0, cart_checks_deleted: 0, on_seen_deleted: 0, untracked_scanned: 0, untracked_alerted: 0 })
    const [, bindings] = pg.raw.mock.calls[0]
    expect(bindings).toEqual(["2026-10-26T12:00:00.000Z", ...AGECHECK_REVIEW_REASONS, 50])
    expect(HELD_ORDERS_SQL).toMatch(/metadata->>'agecheck_status' IN \('held', 'pending'\)/)
    expect(e.db.get("order_old")!.metadata!.agecheck_sweep_expired_at).toBe(now.toISOString())
    expect(e.alerts().map((a) => a.reason)).toEqual(["sweep_expired"])
  })

  it("the shipment backfill paces its calls and stops at RESOURCE_EXHAUSTED", async () => {
    const ac = fakeAgeCheck()
    const orders = ["o1", "o2", "o3"].map((id) => checkoutOrder(CLEARED, { id }))
    const e = fakeContainer(orders)
    ac.client.reportShipment
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new AgeCheckError("resource_exhausted", "slow down", 429, "ReportShipment"))
    const sleep = jest.fn(async () => {})
    const pg = { raw: jest.fn(async () => ({ rows: orders.map((o) => ({ id: o.id, shipped_at: "2026-11-24T00:00:00Z" })) })) }
    const counts = await reportShippedOrders(e.container, fakeDeps(ac.client).deps, pg, { now: new Date("2026-11-25T00:00:00Z"), sleep })
    expect(counts).toEqual({ scanned: 3, reported: 1, skipped: 0, error: 1, deferred: 1 })
    expect(sleep).toHaveBeenCalledTimes(1)
    expect(SHIPPED_ORDERS_SQL).toMatch(/agecheck_shipment_reported_at/)
    // Only tracked orders take a batch slot (integration-tests/http/report-shipments-sql.spec.ts runs it in Postgres).
    expect(SHIPPED_ORDERS_SQL).toContain(
      "AND (coalesce(o.metadata->>'agecheck_status', '') <> '' OR coalesce(o.metadata->>'agecheck_verification_id', '') <> '')"
    )
  })
})
