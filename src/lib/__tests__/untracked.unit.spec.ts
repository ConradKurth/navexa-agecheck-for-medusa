const cancelRun = jest.fn(async () => ({}))
jest.mock("@medusajs/medusa/core-flows", () => ({
  cancelOrderWorkflow: jest.fn(() => ({ run: cancelRun })),
}))

import { UNTRACKED_ALERTED_KEY } from "../deps"
import { orderHoldState } from "../fulfilment"
import { fulfilmentGuard } from "../guards"
import {
  alertUntrackedOrders,
  EXPIRED_ORDERS_SQL,
  HELD_ORDERS_SQL,
  sweepHeldOrders,
  UNTRACKED_BATCH,
  UNTRACKED_CURSOR_SETTING,
  UNTRACKED_GRACE_MINUTES,
  UNTRACKED_ORDERS_SQL,
  UNTRACKED_PAGES,
} from "../jobs"
import { orderSubject } from "../load"
import { resolveOptions } from "../options"
import { attachAndRelease, resetNotWiredAlert, retryClearance } from "../release"
import { evaluateRequirement } from "../requirement"
import { agecheckSummary } from "../summary"
import { agecheckValidateCompleteCart } from "../validate"
import { GET as adminOrderAgeCheck } from "../../api/admin/orders/[id]/agecheck/route"
import { checkoutCart, checkoutOrder, fakeAgeCheck, fakeContainer, fakeDeps, LIVE_FULFIL, LIVE_START } from "./fake-agecheck"

// Untracked orders (0.1.1): a guarded order with no AgeCheck state, typically one placed while the
// mode was "off" (mode off stamps no cart and processes no order). The plugin never exempts an order
// because of the mode it was placed in: such an order is held like any other once checks are back on,
// as in 0.1.0. What 0.1.1 adds is that it is not stranded silently: the release sweep raises one
// untracked_order alert per such order, the order panel asks for Retry clearance, and Retry clearance
// starts its check (an order-bound verification and an emailed link).

const NOW = new Date("2026-11-25T12:00:00Z")
const CREATED = "2026-11-25T11:00:00.000Z"

/** An order AgeCheck never touched (placed while off: no stamp), as Medusa stores it. */
const untracked = (over: Record<string, unknown> = {}) => checkoutOrder({}, { metadata: {}, created_at: CREATED, ...over })

beforeEach(() => {
  cancelRun.mockClear()
  resetNotWiredAlert()
})

/** The guards' request/response doubles (as in guards.unit.spec.ts). */
function call(guard: any, container: unknown, path: string, params: Record<string, string>, body: unknown = {}) {
  const req = { scope: container, params, body, baseUrl: "", path }
  const res: any = { statusCode: 200, body: undefined }
  res.status = jest.fn((c: number) => ((res.statusCode = c), res))
  res.json = jest.fn((b: unknown) => ((res.body = b), res))
  const next = jest.fn()
  return Promise.resolve(guard(req, res, next)).then(() => ({ res, passed: next.mock.calls.length === 1 && next.mock.calls[0].length === 0 }))
}

function env(orders = [untracked()], over: Parameters<typeof fakeDeps>[1] = {}) {
  const e = fakeContainer(orders, { carts: [checkoutCart()] })
  const ac = fakeAgeCheck()
  const { deps, settings, rows } = fakeDeps(ac.client, over)
  e.registry.navexa_agecheck = { deps: () => deps }
  return { ...e, ac, deps, settings, rows }
}

describe("no order is exempt because of the mode it was placed in", () => {
  const options = (mode: "pre-payment" | "after-payment" | "off") =>
    resolveOptions({ startApiKey: LIVE_START, fulfillmentApiKey: LIVE_FULFIL, returnUrl: "https://shop.example/checkout", mode })
  const installed = new Date("2026-06-01T00:00:00Z")

  it("an untracked order created after the install is guarded with checks on, a checkout order and a staff order alike; only the current mode off exempts", async () => {
    const e = fakeContainer()
    for (const order of [untracked(), untracked({ cart: null })]) {
      const subject = await orderSubject(e.container, order)
      const staffOrder = !order.cart
      for (const mode of ["pre-payment", "after-payment"] as const) {
        expect(evaluateRequirement(subject, options(mode), installed)).toEqual({ guarded: true, tracked: false, staffOrder })
      }
      // Mode off decides for now, never for later: nothing about the order changes when it comes back on.
      expect(evaluateRequirement(subject, options("off"), installed)).toEqual({ guarded: false, reason: "mode_off" })
    }
  })

  it("metadata that says the order was placed while off exempts nothing", async () => {
    const claims = { placed_while_off: true, agecheck_placed_while_off: "true", agecheck_mode: "off", agecheck_exempt: "1" }
    const e = env([untracked({ metadata: claims })])
    expect(await orderHoldState(e.container, e.deps, "order_01")).toEqual({ cleared: false, status: "held", reason: null, guarded: true })
    const r = await call(fulfilmentGuard, e.container, "/admin/orders/order_01/fulfillments", { id: "order_01" })
    expect(r.res.statusCode).toBe(409)
    expect(r.res.body).toMatchObject({ code: "agecheck_held", status: "held" })
  })

  it("the validate hook with mode off admits the cart and writes nothing: no cart stamp, no cart check, no setting", async () => {
    const e = env([], { options: { mode: "off" } })
    await expect(agecheckValidateCompleteCart({ cart: checkoutCart() }, { container: e.container })).resolves.toBeUndefined()
    expect(e.settings.size).toBe(0)
    expect(e.rows.size).toBe(0)
    expect(e.cartWrites).toEqual([])
    expect(e.events).toEqual([])
  })

  it("an order placed while off is held when the mode is back on: the fulfilment block answers 409, never 200", async () => {
    for (const mode of ["pre-payment", "after-payment"] as const) {
      for (const order of [untracked(), untracked({ cart: null })]) {
        const e = env([order], { options: { mode } })
        const r = await call(fulfilmentGuard, e.container, "/admin/orders/order_01/fulfillments", { id: "order_01" })
        expect(r.res.statusCode).toBe(409)
        expect(r.res.body).toMatchObject({ code: "agecheck_held", status: "held" })
      }
    }
    // With mode off it is not held (as in 0.1.0): mode off checks nothing.
    const off = env([untracked()], { options: { mode: "off" } })
    expect((await call(fulfilmentGuard, off.container, "/admin/orders/order_01/fulfillments", { id: "order_01" })).passed).toBe(true)
  })
})

describe("the order panel and Retry clearance", () => {
  it("the summary flags an untracked guarded order (the Retry clearance hint), never a tracked, canceled or exempt one", () => {
    const pre = { mode: "pre-payment" as const }
    const s = agecheckSummary({ status: "pending", metadata: {} }, { guarded: true, tracked: false, staffOrder: false }, pre, false)!
    expect(s).toMatchObject({ guarded: true, status: "held", untracked: true, retry: { allowed: true, refusal: null } })
    expect(agecheckSummary({ metadata: { agecheck_status: "held" } }, { guarded: true, tracked: true, staffOrder: false }, pre, false)!.untracked).toBe(false)
    expect(agecheckSummary({ status: "canceled", metadata: {} }, { guarded: true, tracked: false, staffOrder: false }, pre, false)!.untracked).toBe(false)
    expect(agecheckSummary({ metadata: {} }, { guarded: false, reason: "mode_off" }, pre, false)).toBeNull()
  })

  it("GET /admin/orders/:id/agecheck answers 0.1.0's fields, the summary with untracked, and no exemption", async () => {
    const e = env()
    const res: any = { status: jest.fn(() => res), json: jest.fn((b: unknown) => ((res.body = b), res)) }
    await adminOrderAgeCheck({ scope: e.container, params: { id: "order_01" } } as any, res)
    expect(Object.keys(res.body).sort()).toEqual(["agecheck", "test_mode", "unverified_staff_order"])
    expect(res.body).toMatchObject({ unverified_staff_order: false, test_mode: false, agecheck: { guarded: true, exempt_reason: null, status: "held", untracked: true, retry: { allowed: true } } })
  })

  it("Retry clearance on an untracked checkout order binds an order-bound verification and emails the link, without a validate_not_wired alert", async () => {
    const e = env()
    expect(await retryClearance(e.container, "order_01", "admin", { deps: e.deps })).toBe("pending")
    const m = e.db.get("order_01")!.metadata!
    expect(m).toMatchObject({ agecheck_status: "pending", agecheck_bound_by: "order", agecheck_verification_id: expect.stringMatching(/^acv_/), agecheck_link_state: "sent" })
    expect(e.ac.client.createVerification).toHaveBeenCalledWith(expect.objectContaining({ orderExternalId: "order_01" }))
    expect(e.ac.links).toEqual([expect.objectContaining({ verificationId: m.agecheck_verification_id })])
    expect(e.alerts().map((a) => a.reason)).not.toContain("validate_not_wired")
    // From then on it is tracked: no hint, and the release sweep re-checks it.
    const after = agecheckSummary(e.db.get("order_01")!, evaluateRequirement(await orderSubject(e.container, e.db.get("order_01")!), e.deps.options, null), e.deps.options, true)!
    expect(after.untracked).toBe(false)
  })

  it("Retry clearance on an untracked staff order does the same", async () => {
    const e = env([untracked({ cart: null })])
    expect(await retryClearance(e.container, "order_01", "admin", { deps: e.deps })).toBe("pending")
    expect(e.db.get("order_01")!.metadata).toMatchObject({ agecheck_status: "pending", agecheck_bound_by: "order" })
    expect(e.ac.links).toHaveLength(1)
    expect(e.alerts()).toEqual([])
  })

  it("a run the order.placed event starts in a process with checks on still alerts validate_not_wired for a checkout order with no pre-payment check (0.1.0)", async () => {
    const e = env()
    expect(await attachAndRelease(e.container, "order_01", "placed", { deps: e.deps })).toBe("pending")
    expect(e.alerts().map((a) => a.reason)).toEqual(["validate_not_wired"])
  })
})

type ScanRow = { id: string; created_at: string; updated_at: string; sales_channel_id?: string }
/** A fake pg that runs UNTRACKED_ORDERS_SQL's filter and keyset over rows (ISO strings compare like timestamps). */
function pgOver(rows: ScanRow[]) {
  return {
    raw: jest.fn(async (sql: string, bindings: any[] = []) => {
      if (sql === HELD_ORDERS_SQL || sql === EXPIRED_ORDERS_SQL) return { rows: [] }
      if (sql !== UNTRACKED_ORDERS_SQL) throw new Error("unexpected sql")
      const [installed, until, afterAt, afterId, channels, limit] = bindings
      const exempt: string[] = JSON.parse(channels)
      const after = (r: ScanRow) => r.updated_at > afterAt || (r.updated_at === afterAt && r.id > afterId)
      return {
        rows: rows
          .filter((r) => r.created_at >= installed && r.updated_at < until && after(r) && !exempt.includes(r.sales_channel_id ?? ""))
          .sort((a, b) => (a.updated_at + a.id < b.updated_at + b.id ? -1 : 1))
          .slice(0, limit)
          .map((r) => ({ ...r })),
      }
    }),
  }
}
const scanRow = (o: { id: string; created_at?: unknown; sales_channel_id?: unknown }, updated_at?: string): ScanRow => ({
  id: o.id,
  created_at: o.created_at as string,
  updated_at: updated_at ?? (o.created_at as string),
  sales_channel_id: o.sales_channel_id as string,
})

describe("alertUntrackedOrders (release sweep)", () => {
  const order = (id: string, created_at: string, over: Record<string, unknown> = {}) => untracked({ id, created_at, cart: { id: `cart_${id}` }, ...over })
  const INSTALLED = new Date("2026-11-01T00:00:00Z")

  it("alerts once per guarded order with no AgeCheck state, skipping exempt ones, and resumes where it stopped", async () => {
    const orders = [
      order("o1", "2026-11-25T08:00:00.000Z"),
      order("o2", "2026-11-25T08:00:01.000Z", { sales_channel_id: "sc_wholesale" }),
      order("o3", "2026-11-25T08:00:02.000Z", { shipping_methods: [{ shipping_option_id: "so_pickup" }] }),
      order("o4", "2026-11-25T08:00:03.000Z", { cart: null }),
    ]
    const e = fakeContainer(orders)
    const { deps, settings } = fakeDeps(fakeAgeCheck().client, { options: { exemptSalesChannelIds: ["sc_wholesale"], exemptPickup: true }, installedAt: INSTALLED })
    const pg = pgOver(orders.map((o) => scanRow(o)))
    // The exempt channel's order is left out by the query itself; the pickup order is exempt by the rules.
    expect(await alertUntrackedOrders(e.container, deps, pg, NOW)).toEqual({ scanned: 3, alerted: 2, error: 0 })
    const [, bindings] = pg.raw.mock.calls[0]
    expect(bindings).toEqual([INSTALLED.toISOString(), new Date(NOW.getTime() - UNTRACKED_GRACE_MINUTES * 60e3).toISOString(), INSTALLED.toISOString(), "", '["sc_wholesale"]', 100])
    expect(e.alerts()).toEqual([
      expect.objectContaining({ reason: "untracked_order", level: "error", order_id: "o1", extra: { created_at: "2026-11-25T08:00:00.000Z", staff_order: false } }),
      expect.objectContaining({ reason: "untracked_order", order_id: "o4", extra: expect.objectContaining({ staff_order: true }) }),
    ])
    expect(e.alerts()[0].message).toMatch(/press Retry clearance on the order \(the shopper gets a link\) or make an override in the AgeCheck dashboard/)
    expect(JSON.parse(settings.get(UNTRACKED_CURSOR_SETTING)!)).toEqual({ updated_at: "2026-11-25T08:00:03.000Z", id: "o4" })
    expect([...settings.keys()].filter((k) => k.startsWith("untracked_alerted:")).sort()).toEqual([UNTRACKED_ALERTED_KEY("o1"), UNTRACKED_ALERTED_KEY("o4")])
    expect(settings.get(UNTRACKED_ALERTED_KEY("o1"))).toBe(NOW.toISOString())
    // The next sweep starts after the cursor: no order is alerted twice.
    expect(await alertUntrackedOrders(e.container, deps, pg, NOW)).toEqual({ scanned: 0, alerted: 0, error: 0 })
    expect(e.alerts()).toHaveLength(2)
    // Alerting changed nothing on the orders: they stay held, and exempt nothing.
    expect(e.writes).toEqual([])
  })

  it("alerts a draft converted after the scan passed its creation, once (the draft keeps its created_at)", async () => {
    const draft = order("d1", "2026-11-23T12:00:00.000Z", { cart: null })
    const regular = order("r1", "2026-11-24T12:00:00.000Z")
    const e = fakeContainer([draft, regular])
    const { deps } = fakeDeps(fakeAgeCheck().client, { installedAt: INSTALLED })
    // The draft is not an order yet: the query leaves it out (is_draft_order).
    const rows = [scanRow(regular)]
    const pg = pgOver(rows)
    expect(await alertUntrackedOrders(e.container, deps, pg, NOW)).toEqual({ scanned: 1, alerted: 1, error: 0 })
    // Converted later (while mode was off, or with a failed order.placed run): status and
    // is_draft_order change, so updated_at moves; created_at does not.
    rows.push(scanRow(draft, "2026-11-25T11:50:00.000Z"))
    // Inside its grace period it is left to its order.placed run.
    expect(await alertUntrackedOrders(e.container, deps, pg, NOW)).toEqual({ scanned: 0, alerted: 0, error: 0 })
    const later = new Date(NOW.getTime() + 20 * 60e3)
    expect(await alertUntrackedOrders(e.container, deps, pg, later)).toEqual({ scanned: 1, alerted: 1, error: 0 })
    expect(await alertUntrackedOrders(e.container, deps, pg, later)).toEqual({ scanned: 0, alerted: 0, error: 0 })
    expect(e.alerts().map((a) => [a.order_id, a.extra])).toEqual([
      ["r1", { created_at: "2026-11-24T12:00:00.000Z", staff_order: false }],
      ["d1", { created_at: "2026-11-23T12:00:00.000Z", staff_order: true }],
    ])
  })

  it("an alerted order that changes again comes round again and is not alerted twice; an exempt one is checked again", async () => {
    const orders = [order("o1", "2026-11-25T08:00:00.000Z"), order("o2", "2026-11-25T08:00:01.000Z", { cart: null })]
    const e = fakeContainer(orders)
    const { deps } = fakeDeps(fakeAgeCheck().client, { options: { staffOrders: "exempt" }, installedAt: INSTALLED })
    const rows = orders.map((o) => scanRow(o))
    const pg = pgOver(rows)
    expect(await alertUntrackedOrders(e.container, deps, pg, NOW)).toEqual({ scanned: 2, alerted: 1, error: 0 })
    // Staff edit both orders (a note, an address): both are scanned again; o1 is not alerted again,
    // o2 (a staff order the store exempts) is still exempt.
    for (const r of rows) r.updated_at = "2026-11-25T11:00:00.000Z"
    const has = jest.spyOn(deps.untrackedAlerts!, "has")
    expect(await alertUntrackedOrders(e.container, deps, pg, NOW)).toEqual({ scanned: 2, alerted: 0, error: 0 })
    expect(has.mock.calls.map(([id]) => id)).toEqual(["o1", "o2"])
    expect(e.alerts().map((a) => a.order_id)).toEqual(["o1"])
  })

  it("an order that became tracked (Retry clearance) or canceled since the query is not alerted", async () => {
    const orders = [order("o1", "2026-11-25T08:00:00.000Z", { metadata: { agecheck_status: "pending" } }), order("o2", "2026-11-25T08:00:01.000Z", { status: "canceled" })]
    const e = fakeContainer(orders)
    const { deps } = fakeDeps(fakeAgeCheck().client, { installedAt: INSTALLED })
    // The rows as an earlier read returned them, before the changes.
    expect(await alertUntrackedOrders(e.container, deps, pgOver(orders.map((o) => scanRow(o))), NOW)).toEqual({ scanned: 2, alerted: 0, error: 0 })
    expect(e.alerts()).toEqual([])
  })

  it("reads up to UNTRACKED_PAGES pages per sweep, saving its place after each", async () => {
    const orders = Array.from({ length: UNTRACKED_BATCH * UNTRACKED_PAGES + 30 }, (_, i) =>
      order(`o${String(i).padStart(4, "0")}`, new Date(Date.parse("2026-11-25T08:00:00.000Z") + i * 1000).toISOString(), { sales_channel_id: "sc_wholesale" })
    )
    const e = fakeContainer(orders)
    const { deps, settings } = fakeDeps(fakeAgeCheck().client)
    const pg = pgOver(orders.map((o) => scanRow(o)))
    const set = jest.spyOn(deps.settings, "set")
    // Every order is held (no exemption here), so each one is alerted once.
    expect(await alertUntrackedOrders(e.container, deps, pg, NOW)).toEqual({ scanned: UNTRACKED_BATCH * UNTRACKED_PAGES, alerted: UNTRACKED_BATCH * UNTRACKED_PAGES, error: 0 })
    expect(pg.raw).toHaveBeenCalledTimes(UNTRACKED_PAGES)
    expect(set).toHaveBeenCalledTimes(UNTRACKED_PAGES)
    expect(await alertUntrackedOrders(e.container, deps, pg, NOW)).toEqual({ scanned: 30, alerted: 30, error: 0 })
    expect(JSON.parse(settings.get(UNTRACKED_CURSOR_SETTING)!).id).toBe(orders[orders.length - 1].id)
    expect(new Set(e.alerts().map((a) => a.order_id)).size).toBe(orders.length)
  })

  it("leaves an order in its grace period to its order.placed run, and stops at an error so the next sweep retries it", async () => {
    const orders = [order("o1", "2026-11-25T11:00:00.000Z"), order("o2", "2026-11-25T11:50:00.000Z")]
    const e = fakeContainer(orders)
    const { deps, settings } = fakeDeps(fakeAgeCheck().client)
    const pg = pgOver(orders.map((o) => scanRow(o)))
    e.graph.mockRejectedValueOnce(new Error("db down"))
    expect(await alertUntrackedOrders(e.container, deps, pg, NOW)).toEqual({ scanned: 0, alerted: 0, error: 1 })
    expect(settings.has(UNTRACKED_CURSOR_SETTING)).toBe(false)
    expect(await alertUntrackedOrders(e.container, deps, pg, NOW)).toEqual({ scanned: 1, alerted: 1, error: 0 })
    expect(e.alerts().map((a) => a.order_id)).toEqual(["o1"])
  })

  it("an alert whose record cannot be written comes again on the next sweep (at least once, never lost)", async () => {
    const orders = [order("o1", "2026-11-25T08:00:00.000Z")]
    const e = fakeContainer(orders)
    const { deps } = fakeDeps(fakeAgeCheck().client)
    const pg = pgOver(orders.map((o) => scanRow(o)))
    jest.spyOn(deps.untrackedAlerts!, "record").mockRejectedValueOnce(new Error("db down"))
    expect(await alertUntrackedOrders(e.container, deps, pg, NOW)).toEqual({ scanned: 0, alerted: 0, error: 1 })
    expect(await alertUntrackedOrders(e.container, deps, pg, NOW)).toEqual({ scanned: 1, alerted: 1, error: 0 })
    expect(await alertUntrackedOrders(e.container, deps, pg, NOW)).toEqual({ scanned: 0, alerted: 0, error: 0 })
    expect(e.alerts().map((a) => a.order_id)).toEqual(["o1", "o1"])
  })

  it("without the alert store (deps built the 0.1.0 way) it still alerts each order the scan reaches", async () => {
    const orders = [order("o1", "2026-11-25T08:00:00.000Z")]
    const e = fakeContainer(orders)
    const { deps } = fakeDeps(fakeAgeCheck().client)
    delete deps.untrackedAlerts
    expect(await alertUntrackedOrders(e.container, deps, pgOver(orders.map((o) => scanRow(o))), NOW)).toEqual({ scanned: 1, alerted: 1, error: 0 })
  })

  it("does nothing while mode is off, so the cursor never passes orders the mode will hold once it is back on", async () => {
    const orders = [order("o1", "2026-11-25T08:00:00.000Z")]
    const e = fakeContainer(orders)
    const off = fakeDeps(fakeAgeCheck().client, { options: { mode: "off" } })
    const pg = pgOver(orders.map((o) => scanRow(o)))
    expect(await alertUntrackedOrders(e.container, off.deps, pg, NOW)).toEqual({ scanned: 0, alerted: 0, error: 0 })
    expect(pg.raw).not.toHaveBeenCalled()
    expect(off.settings.size).toBe(0)
    // Back on (the same settings table): the order placed while off is alerted.
    const on = fakeDeps(fakeAgeCheck().client)
    for (const [k, v] of off.settings) on.settings.set(k, v)
    expect(await alertUntrackedOrders(e.container, on.deps, pg, NOW)).toEqual({ scanned: 1, alerted: 1, error: 0 })
  })

  it("the sweep counts the scan, and an error in it never stops the rest of the sweep", async () => {
    const e = fakeContainer([order("o1", "2026-11-25T08:00:00.000Z")])
    const { deps } = fakeDeps(fakeAgeCheck().client)
    const pg = pgOver([scanRow(order("o1", "2026-11-25T08:00:00.000Z"))])
    expect(await sweepHeldOrders(e.container, deps, pg, NOW)).toMatchObject({ error: 0, untracked_scanned: 1, untracked_alerted: 1, cart_checks_deleted: 0 })
    jest.spyOn(deps.settings, "get").mockRejectedValueOnce(new Error("db down"))
    expect(await sweepHeldOrders(e.container, deps, pg, NOW)).toMatchObject({ error: 1, cart_checks_deleted: 0 })
  })
})
