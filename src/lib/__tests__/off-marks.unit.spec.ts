const cancelRun = jest.fn(async () => ({}))
jest.mock("@medusajs/medusa/core-flows", () => ({
  cancelOrderWorkflow: jest.fn(() => ({ run: cancelRun })),
}))

import { EventEmitter } from "events"
import { MedusaError } from "@medusajs/framework/utils"
import type { OffMarkStore } from "../deps"
import { orderHoldState } from "../fulfilment"
import { adminDraftOrderGuard, adminOrderUpdateGuard, draftConvertOffMark, fulfilmentGuard, storeCartGuard } from "../guards"
import {
  alertUntrackedOrders,
  CART_CHECK_TTL_DAYS,
  EXPIRED_ORDERS_SQL,
  HELD_ORDERS_SQL,
  ON_SEEN_TTL_DAYS,
  sweepHeldOrders,
  UNTRACKED_BATCH,
  UNTRACKED_CURSOR_SETTING,
  UNTRACKED_GRACE_MINUTES,
  UNTRACKED_ORDERS_SQL,
  UNTRACKED_PAGES,
} from "../jobs"
import { orderRequirement } from "../load"
import {
  BOOT_ID,
  CHECKOUT_MARK_WINDOW_MS,
  markCheckoutPlacedWhileOff,
  markDraftConversionPlacedWhileOff,
  newOffMark,
  newOnSeen,
  OFF_MARK_KEY,
  ON_SEEN_KEY,
  parseOffMark,
  recordCartSeenOn,
  UNTRACKED_ALERTED_KEY,
  validOffMark,
} from "../off-marks"
import { resolveOptions } from "../options"
import { attachAndRelease, resetNotWiredAlert, retryClearance } from "../release"
import { evaluateRequirement } from "../requirement"
import { agecheckSummary } from "../summary"
import { agecheckValidateCompleteCart, decideCheckout } from "../validate"
import NavexaAgeCheckModuleService from "../../modules/navexa_agecheck/service"
import { checkoutCart, checkoutOrder, fakeAgeCheck, fakeContainer, fakeDeps, LIVE_FULFIL, LIVE_START } from "./fake-agecheck"

// Orders placed while mode was "off" (0.1.1): the per-order mark only a process in mode off writes
// (the validate hook for a checkout, the convert-to-order route for a draft), the on_seen row only a
// process with checks on writes (it voids the cart's mark), the rule that exempts an untracked order
// only with a valid mark, every guarded path failing closed without one, processes in different
// modes completing one cart, and the recovery for an untracked order (one alert from the sweep,
// the Retry clearance hint).

const NOW = new Date("2026-11-25T12:00:00Z")
const CREATED = "2026-11-25T11:00:00.000Z"
const checkoutMark = (over: Record<string, unknown> = {}) =>
  JSON.stringify({ ...newOffMark("checkout", { cart_id: "cart_01" }, new Date("2026-11-25T10:59:58Z")), ...over })
const draftMark = (orderId = "order_01") => JSON.stringify(newOffMark("draft_order", { order_id: orderId }, new Date("2026-11-25T11:30:00Z")))

/** An order AgeCheck never touched (placed while off: no stamp), as Medusa stores it. */
const untracked = (over: Record<string, unknown> = {}) => checkoutOrder({}, { metadata: {}, created_at: CREATED, ...over })

beforeEach(() => {
  cancelRun.mockClear()
  resetNotWiredAlert()
})

describe("the mark", () => {
  it("carries the mode, this process's boot id, the time and what placed the order", () => {
    const mark = newOffMark("checkout", { cart_id: "cart_01" }, NOW)
    expect(mark).toEqual({ v: 1, mode: "off", boot_id: BOOT_ID, at: NOW.toISOString(), source: "checkout", cart_id: "cart_01" })
    expect(BOOT_ID).toMatch(/^[0-9a-f-]{36}$/)
    expect(parseOffMark(JSON.stringify(mark))).toEqual(mark)
  })

  it.each([
    ["another mode", { mode: "pre-payment" }],
    ["no boot id", { boot_id: "" }],
    ["a bad time", { at: "yesterday" }],
    ["an unknown source", { source: "import" }],
    ["another version", { v: 2 }],
  ])("is not a mark with %s", (_label, over) => {
    expect(parseOffMark(checkoutMark(over))).toBeNull()
  })

  it("is not a mark when the stored value is not one", () => {
    for (const raw of [undefined, null, "", "{", "[]", "true", 7, { v: 1 }]) expect(parseOffMark(raw)).toBeNull()
  })

  it("a draft_order mark counts for the order it names, a checkout mark for its cart's order created just after it", () => {
    const subject = { id: "order_01", cart_id: "cart_01", created_at: CREATED }
    expect(validOffMark({ order: draftMark() }, subject)).toBe(true)
    expect(validOffMark({ order: draftMark("order_02") }, subject)).toBe(false)
    expect(validOffMark({ cart: checkoutMark() }, subject)).toBe(true)
    expect(validOffMark({ cart: checkoutMark({ cart_id: "cart_02" }) }, subject)).toBe(false)
    expect(validOffMark({ cart: checkoutMark() }, { ...subject, cart_id: null })).toBe(false)
    // Only the validate hook writes cart marks.
    expect(validOffMark({ cart: checkoutMark({ source: "draft_order" }) }, subject)).toBe(false)
    expect(validOffMark({ cart: checkoutMark() }, { ...subject, created_at: null })).toBe(false)
    expect(validOffMark(null, subject)).toBe(false)
  })

  it("a checkout mark binds to the completion that wrote it: an order created before it, or too long after, is not exempt", () => {
    const at = new Date("2026-11-25T10:00:00Z").getTime()
    const mark = { cart: checkoutMark({ at: new Date(at).toISOString() }) }
    const created = (ms: number) => ({ id: "order_01", cart_id: "cart_01", created_at: new Date(at + ms).toISOString() })
    expect(validOffMark(mark, created(0))).toBe(true)
    expect(validOffMark(mark, created(2000))).toBe(true)
    expect(validOffMark(mark, created(CHECKOUT_MARK_WINDOW_MS))).toBe(true)
    expect(validOffMark(mark, created(CHECKOUT_MARK_WINDOW_MS + 1))).toBe(false)
    // The order existed before the off process wrote the mark: another completion placed it.
    expect(validOffMark(mark, created(-1))).toBe(false)
    expect(validOffMark(mark, created(-30e3))).toBe(false)
  })

  it("a cart a process with checks on saw has no valid checkout mark, whatever the on_seen row holds; a draft_order mark is unaffected", () => {
    const subject = { id: "order_01", cart_id: "cart_01", created_at: CREATED }
    const seen = JSON.stringify(newOnSeen("after-payment", new Date("2026-11-25T10:59:57Z")))
    expect(validOffMark({ cart: checkoutMark(), cartSeenOn: seen }, subject)).toBe(false)
    for (const junk of ["", "{", "x", 0, false, {}]) expect(validOffMark({ cart: checkoutMark(), cartSeenOn: junk }, subject)).toBe(false)
    expect(validOffMark({ cart: checkoutMark(), cartSeenOn: undefined }, subject)).toBe(true)
    expect(validOffMark({ cart: checkoutMark(), cartSeenOn: null }, subject)).toBe(true)
    expect(validOffMark({ order: draftMark(), cartSeenOn: seen }, { ...subject, cart_id: null })).toBe(true)
  })
})

describe("evaluateRequirement with and without a mark", () => {
  const options = resolveOptions({ startApiKey: LIVE_START, fulfillmentApiKey: LIVE_FULFIL, returnUrl: "https://shop.example/checkout" })
  const installed = new Date("2026-06-01T00:00:00Z")
  const order = (over: Record<string, unknown> = {}) => ({ kind: "order" as const, id: "order_01", metadata: {}, sales_channel_id: "sc_store", cart_id: "cart_01", created_at: CREATED, ...over })

  it("exempts an untracked order only with a valid mark", () => {
    expect(evaluateRequirement(order(), options, installed)).toEqual({ guarded: true, tracked: false, staffOrder: false })
    expect(evaluateRequirement(order({ offMarks: { cart: checkoutMark() } }), options, installed)).toEqual({ guarded: false, reason: "placed_while_off" })
    expect(evaluateRequirement(order({ cart_id: null, offMarks: { order: draftMark() } }), options, installed)).toEqual({ guarded: false, reason: "placed_while_off" })
    expect(evaluateRequirement(order({ offMarks: { cart: checkoutMark({ mode: "after-payment" }) } }), options, installed).guarded).toBe(true)
    expect(evaluateRequirement(order({ offMarks: { order: undefined, cart: undefined } }), options, installed).guarded).toBe(true)
  })

  it("never exempts an order on the AgeCheck track, whatever its mark", () => {
    const tracked = order({ metadata: { agecheck_status: "held" }, offMarks: { cart: checkoutMark() } })
    expect(evaluateRequirement(tracked, options, installed)).toEqual({ guarded: true, tracked: true, staffOrder: false })
    expect(evaluateRequirement(order({ metadata: { agecheck_verification_id: "acv_1" }, offMarks: { order: draftMark() } }), options, installed).guarded).toBe(true)
  })

  it("a claim in metadata is no mark: only the plugin's table counts", () => {
    const claim = { agecheck_placed_while_off: checkoutMark(), placed_while_off: checkoutMark(), [OFF_MARK_KEY.cart("cart_01")]: checkoutMark() }
    expect(evaluateRequirement(order({ metadata: claim }), options, installed)).toEqual({ guarded: true, tracked: false, staffOrder: false })
  })

  it("keeps the other reasons first, and ignores marks on a cart", () => {
    expect(evaluateRequirement(order({ offMarks: { cart: checkoutMark() } }), { ...options, mode: "off" }, installed)).toEqual({ guarded: false, reason: "mode_off" })
    expect(evaluateRequirement(order({ created_at: "2026-05-01T00:00:00Z", offMarks: { cart: checkoutMark() } }), options, installed)).toMatchObject({ reason: "before_install" })
    expect(evaluateRequirement({ kind: "cart", offMarks: { cart: checkoutMark() } }, options, null).guarded).toBe(true)
  })
})

describe("orderRequirement", () => {
  it("reads the marks only for an untracked order the rules hold, and a read error propagates", async () => {
    const env = fakeContainer()
    const { deps, settings } = fakeDeps(fakeAgeCheck().client)
    const find = jest.spyOn(deps.offMarks!, "find")
    expect(await orderRequirement(env.container, deps, checkoutOrder())).toMatchObject({ guarded: true, tracked: true })
    expect(await orderRequirement(env.container, deps, untracked({ sales_channel_id: "sc_x" }))).toMatchObject({ guarded: true })
    expect(find).toHaveBeenCalledTimes(1)
    settings.set(OFF_MARK_KEY.cart("cart_01"), checkoutMark())
    expect(await orderRequirement(env.container, deps, untracked())).toEqual({ guarded: false, reason: "placed_while_off" })
    expect(find).toHaveBeenLastCalledWith("order_01", "cart_01")
    find.mockRejectedValueOnce(new Error("db down"))
    await expect(orderRequirement(env.container, deps, untracked())).rejects.toThrow("db down")
  })

  it("deps built the 0.1.0 way (no mark store) read no mark: the order stays guarded", async () => {
    const env = fakeContainer()
    const { deps } = fakeDeps(fakeAgeCheck().client)
    delete deps.offMarks
    expect(await orderRequirement(env.container, deps, untracked())).toMatchObject({ guarded: true, tracked: false })
  })
})

describe("only a process in mode off writes a mark", () => {
  it("the checkout writer marks the cart in mode off and does nothing in any other mode", async () => {
    const logger = { warn: jest.fn() }
    for (const mode of ["pre-payment", "after-payment"] as const) {
      const { deps, settings } = fakeDeps(fakeAgeCheck().client, { options: { mode } })
      expect(await markCheckoutPlacedWhileOff(deps, "cart_01", logger, NOW)).toBe(false)
      expect(await markDraftConversionPlacedWhileOff(deps, "order_01", NOW)).toBe(false)
      expect([...settings.keys()]).toEqual([])
    }
    const { deps, settings } = fakeDeps(fakeAgeCheck().client, { options: { mode: "off" } })
    expect(await markCheckoutPlacedWhileOff(deps, "cart_01", logger, NOW)).toBe(true)
    expect(JSON.parse(settings.get(OFF_MARK_KEY.cart("cart_01"))!)).toEqual({ v: 1, mode: "off", boot_id: BOOT_ID, at: NOW.toISOString(), source: "checkout", cart_id: "cart_01" })
    expect(await markDraftConversionPlacedWhileOff(deps, "order_09", NOW)).toBe(true)
    expect(JSON.parse(settings.get(OFF_MARK_KEY.order("order_09"))!)).toMatchObject({ mode: "off", source: "draft_order", order_id: "order_09" })
    // A store error never refuses an off checkout: the order is held later instead (and alerted).
    jest.spyOn(deps.offMarks!, "writeCart").mockRejectedValueOnce(new Error("db down"))
    expect(await markCheckoutPlacedWhileOff(deps, "cart_02", logger, NOW)).toBe(false)
    expect(logger.warn).toHaveBeenCalledWith(expect.stringMatching(/cart_02.*held when the mode is back on/))
  })

  it("the module's store refuses a write from a process that is not in mode off", async () => {
    const store = (mode: "off" | "pre-payment" | "after-payment") => {
      const svc = Object.create(NavexaAgeCheckModuleService.prototype)
      svc.options_ = resolveOptions({ startApiKey: LIVE_START, fulfillmentApiKey: LIVE_FULFIL, returnUrl: "https://shop.example/checkout", mode })
      svc.putSetting_ = jest.fn(async () => undefined)
      const rows = new Map<string, string>([[OFF_MARK_KEY.cart("cart_01"), checkoutMark()]])
      svc.listSettings = jest.fn(async (filter: { key: string | string[] }) => {
        const keys = Array.isArray(filter.key) ? filter.key : [filter.key]
        return keys.filter((k) => rows.has(k)).map((k) => ({ id: `acst_${k}`, key: k, value: rows.get(k) }))
      })
      svc.createSettings = jest.fn(async ({ key, value }: { key: string; value: string }) => void rows.set(key, value))
      svc.updateSettings = jest.fn(async ({ id, value }: { id: string; value: string }) => void rows.set(id.slice("acst_".length), value))
      svc.deleteSettings = jest.fn(async () => undefined)
      return { svc, rows, marks: svc.offMarkStore() }
    }
    const mark = newOffMark("draft_order", { order_id: "order_01" }, NOW)
    for (const mode of ["pre-payment", "after-payment"] as const) {
      const { svc, rows, marks } = store(mode)
      await expect(marks.writeOrder("order_01", mark)).rejects.toThrow(/only a process with mode "off"/)
      await expect(marks.writeCart("cart_01", mark)).rejects.toThrow(/only a process with mode "off"/)
      expect(svc.putSetting_).not.toHaveBeenCalled()
      // Recording that it saw the cart is what an on process does at checkout: one row, which a
      // repeat rewrites (its updated_at is the sweep's clock).
      await marks.markCartSeenOn("cart_01", newOnSeen(mode, NOW))
      await marks.markCartSeenOn("cart_01", newOnSeen(mode, new Date(NOW.getTime() + 1000)))
      expect(svc.createSettings).toHaveBeenCalledTimes(1)
      expect(svc.updateSettings).toHaveBeenCalledTimes(1)
      expect(JSON.parse(rows.get(ON_SEEN_KEY.cart("cart_01"))!)).toEqual({ v: 1, mode, boot_id: BOOT_ID, at: new Date(NOW.getTime() + 1000).toISOString() })
      expect(await marks.find("order_01", "cart_01")).toEqual({ order: undefined, cart: checkoutMark(), cartSeenOn: rows.get(ON_SEEN_KEY.cart("cart_01")) })
      expect(svc.listSettings).toHaveBeenLastCalledWith({ key: [OFF_MARK_KEY.order("order_01"), OFF_MARK_KEY.cart("cart_01"), ON_SEEN_KEY.cart("cart_01")] }, { take: 3 })
    }
    const { svc, rows, marks } = store("off")
    await marks.writeOrder("order_01", mark)
    expect(svc.putSetting_).toHaveBeenCalledWith(OFF_MARK_KEY.order("order_01"), JSON.stringify(mark))
    await expect(marks.markCartSeenOn("cart_01", newOnSeen("pre-payment", NOW))).rejects.toThrow(/mode "off" never records an on_seen row/)
    expect(rows.has(ON_SEEN_KEY.cart("cart_01"))).toBe(false)
    // The generic setting writer (deps.settings.set) never writes a mark, an on_seen row or an alert record, in any mode.
    for (const mode of ["off", "pre-payment"] as const) {
      const s = store(mode).svc
      await expect(s.deps().settings.set(OFF_MARK_KEY.order("order_01"), JSON.stringify(mark))).rejects.toThrow(/written only by a process with mode "off"/)
      await expect(s.setSetting(OFF_MARK_KEY.cart("cart_01"), JSON.stringify(mark))).rejects.toThrow(/written only by a process with mode "off"/)
      await expect(s.setSetting(ON_SEEN_KEY.cart("cart_01"), "{}")).rejects.toThrow(/on_seen:\* settings are written only by a process with checks on/)
      await expect(s.deps().settings.set(UNTRACKED_ALERTED_KEY("order_01"), NOW.toISOString())).rejects.toThrow(/untracked_alerted:\* settings are written only by the release sweep/)
      expect(s.putSetting_).not.toHaveBeenCalled()
      expect(s.createSettings).not.toHaveBeenCalled()
    }
    // A cartless order reads only its own mark.
    expect(await marks.find("order_01", null)).toEqual({ order: undefined, cart: undefined, cartSeenOn: undefined })
  })

  it("the module's stores insert an on_seen row or an alert record once, even when two processes insert it at once", async () => {
    const svc = Object.create(NavexaAgeCheckModuleService.prototype)
    svc.options_ = resolveOptions({ startApiKey: LIVE_START, fulfillmentApiKey: LIVE_FULFIL, returnUrl: "https://shop.example/checkout", mode: "after-payment" })
    const rows = new Map<string, string>()
    svc.listSettings = jest.fn(async (filter: { key: string }) => (rows.has(filter.key) ? [{ id: "acst_1" }] : []))
    // The other process's insert lands between this one's read and its insert: the unique index refuses it.
    svc.createSettings = jest.fn(async ({ key }: { key: string }) => {
      rows.set(key, "theirs")
      throw new Error('duplicate key value violates unique constraint "IDX_navexa_agecheck_setting_key"')
    })
    await expect(svc.offMarkStore().markCartSeenOn("cart_01", newOnSeen("after-payment", NOW))).resolves.toBeUndefined()
    await expect(svc.untrackedAlertStore().record("order_01", NOW)).resolves.toBeUndefined()
    expect(await svc.untrackedAlertStore().has("order_01")).toBe(true)
    expect(await svc.untrackedAlertStore().has("order_02")).toBe(false)
    // Any other insert error still throws (the hook then refuses the cart).
    svc.createSettings = jest.fn(async () => {
      throw new Error("db down")
    })
    await expect(svc.offMarkStore().markCartSeenOn("cart_02", newOnSeen("after-payment", NOW))).rejects.toThrow("db down")
  })

  /** The module service over an in-memory settings table, rows keyed by id (as the module stores them). */
  function moduleStore(mode: "pre-payment" | "after-payment" = "pre-payment") {
    const svc = Object.create(NavexaAgeCheckModuleService.prototype)
    svc.options_ = resolveOptions({ startApiKey: LIVE_START, fulfillmentApiKey: LIVE_FULFIL, returnUrl: "https://shop.example/checkout", mode })
    let n = 0
    const table = new Map<string, { id: string; key: string; value: string }>()
    const byKey = (key: string) => [...table.values()].find((r) => r.key === key)
    svc.listSettings = jest.fn(async (filter: { key?: string; id?: string[] }) => {
      if (filter.id) return filter.id.filter((id) => table.has(id)).map((id) => ({ id }))
      const row = byKey(filter.key!)
      return row ? [{ ...row }] : []
    })
    svc.createSettings = jest.fn(async ({ key, value }: { key: string; value: string }) => {
      if (byKey(key)) throw new Error('duplicate key value violates unique constraint "IDX_navexa_agecheck_setting_key"')
      const id = `acst_${++n}`
      table.set(id, { id, key, value })
    })
    svc.updateSettings = jest.fn(async ({ id, value }: { id: string; value: string }) => {
      const row = table.get(id)
      if (!row) throw new MedusaError(MedusaError.Types.NOT_FOUND, `Setting with id "${id}" not found`)
      row.value = value
    })
    return { svc, table, byKey, marks: svc.offMarkStore() as OffMarkStore }
  }

  it("the module's store rewrites a cart's on_seen row on a repeat, and inserts a new one when the sweep deleted it between the read and the write", async () => {
    const { svc, table, byKey, marks } = moduleStore()
    const key = ON_SEEN_KEY.cart("cart_01")
    await marks.markCartSeenOn("cart_01", newOnSeen("pre-payment", NOW))
    const later = new Date(NOW.getTime() + 60e3)
    await marks.markCartSeenOn("cart_01", newOnSeen("pre-payment", later))
    expect(table.size).toBe(1)
    expect(JSON.parse(byKey(key)!.value).at).toBe(later.toISOString())
    // The sweep deletes the row after this process read it: the update finds no row, so it inserts.
    const read = svc.listSettings.getMockImplementation()!
    svc.listSettings.mockImplementationOnce(async (filter: any) => {
      const rows = await read(filter)
      table.delete(byKey(key)!.id)
      return rows
    })
    const latest = new Date(NOW.getTime() + 120e3)
    await marks.markCartSeenOn("cart_01", newOnSeen("pre-payment", latest))
    expect(JSON.parse(byKey(key)!.value).at).toBe(latest.toISOString())
    // The same when the row goes after the update's own read (the update then changes no row).
    svc.updateSettings.mockImplementationOnce(async ({ id }: { id: string }) => void table.delete(id))
    await marks.markCartSeenOn("cart_01", newOnSeen("pre-payment", NOW))
    expect(byKey(key)).toBeDefined()
    // Any other update error refuses (the hook then refuses the cart).
    svc.updateSettings.mockRejectedValueOnce(new Error("db down"))
    await expect(marks.markCartSeenOn("cart_01", newOnSeen("pre-payment", NOW))).rejects.toThrow("db down")
  })

  it("the module's sweep deletes each expired cart's off mark before its on_seen row, and keeps a row rewritten since its read", async () => {
    const svc = Object.create(NavexaAgeCheckModuleService.prototype)
    svc.options_ = resolveOptions({ startApiKey: LIVE_START, fulfillmentApiKey: LIVE_FULFIL, returnUrl: "https://shop.example/checkout", mode: "pre-payment" })
    const calls: unknown[] = []
    svc.listSettings = jest.fn(async (filter: any) =>
      filter.id
        ? [{ id: "acst_2" }] // a process with checks on rewrote cart_02's row after the read: the delete's own age check kept it
        : [
            { id: "acst_1", key: ON_SEEN_KEY.cart("cart_01") },
            { id: "acst_2", key: ON_SEEN_KEY.cart("cart_02") },
          ]
    )
    svc.deleteSettings = jest.fn(async (selector: unknown) => void calls.push(selector))
    const before = new Date(NOW.getTime() - ON_SEEN_TTL_DAYS * 86400e3)
    expect(await svc.offMarkStore().deleteSeenOlderThan(before)).toBe(1)
    expect(svc.listSettings).toHaveBeenNthCalledWith(1, { key: { $like: "on\\_seen:%" }, updated_at: { $lt: before } }, { select: ["id", "key"], take: 500 })
    expect(calls).toEqual([{ key: [OFF_MARK_KEY.cart("cart_01"), OFF_MARK_KEY.cart("cart_02")] }, { id: ["acst_1", "acst_2"], updated_at: { $lt: before } }])
    // The marks cannot be deleted: no on_seen row goes (it keeps voiding them); the sweep counts an error.
    svc.deleteSettings = jest.fn(async () => {
      throw new Error("db down")
    })
    await expect(svc.offMarkStore().deleteSeenOlderThan(before)).rejects.toThrow("db down")
    expect(svc.deleteSettings).toHaveBeenCalledTimes(1)
    // Nothing expired: nothing deleted.
    svc.listSettings = jest.fn(async () => [])
    svc.deleteSettings = jest.fn()
    expect(await svc.offMarkStore().deleteSeenOlderThan(before)).toBe(0)
    expect(svc.deleteSettings).not.toHaveBeenCalled()
  })

  function hookEnv(mode: "off" | "pre-payment" | "after-payment") {
    const ac = fakeAgeCheck()
    const env = fakeContainer()
    const { deps, settings } = fakeDeps(ac.client, { options: { mode } })
    env.registry.navexa_agecheck = { deps: () => deps }
    return { ...env, ac, deps, settings }
  }
  const run = (env: ReturnType<typeof hookEnv>, cart = checkoutCart()) =>
    agecheckValidateCompleteCart({ input: { id: cart.id }, cart }, { container: env.container }).then(
      () => "ok",
      (e: Error) => e.message
    )

  it("the validate hook in mode off admits the cart and marks it, and writes no on_seen row", async () => {
    const t = hookEnv("off")
    expect(await run(t)).toBe("ok")
    expect(parseOffMark(t.settings.get(OFF_MARK_KEY.cart("cart_01")))).toMatchObject({ mode: "off", source: "checkout", cart_id: "cart_01", boot_id: BOOT_ID })
    expect(t.settings.has(ON_SEEN_KEY.cart("cart_01"))).toBe(false)
    await recordCartSeenOn(t.deps, "cart_01")
    expect(t.settings.has(ON_SEEN_KEY.cart("cart_01"))).toBe(false)
    // A forged agecheck_* key is refused even in mode off, and marks nothing.
    const forged = hookEnv("off")
    expect(await run(forged, checkoutCart({ metadata: { agecheck_status: "cleared" } }))).toMatch(/not been age-verified/)
    expect(forged.settings.size).toBe(0)
  })

  it("the validate hook in any other mode never marks, and records that it saw the cart before deciding, on refusal and admission alike", async () => {
    for (const mode of ["pre-payment", "after-payment"] as const) {
      const t = hookEnv(mode)
      // A mark an off process left on the cart (its completion failed after the check).
      t.settings.set(OFF_MARK_KEY.cart("cart_01"), checkoutMark())
      // pre-payment refuses this cart (no pass), after-payment admits it: both record the cart, neither marks it.
      expect(await run(t)).toBe(mode === "pre-payment" ? "This order has not been age-verified. Please confirm you are 21 or older and try again." : "ok")
      expect(JSON.parse(t.settings.get(ON_SEEN_KEY.cart("cart_01"))!)).toEqual({ v: 1, mode, boot_id: BOOT_ID, at: expect.any(String) })
      expect(t.settings.get(OFF_MARK_KEY.cart("cart_01"))).toBe(checkoutMark())
      // The mark left on the cart exempts no order placed from it.
      const marks = await t.deps.offMarks!.find("order_01", "cart_01")
      expect(validOffMark(marks, { id: "order_01", cart_id: "cart_01", created_at: CREATED })).toBe(false)
    }
  })

  it("a repeat completion in an on process (a payment webhook after an off server placed the order) keeps that order's mark valid", async () => {
    const t = hookEnv("pre-payment")
    t.settings.set(OFF_MARK_KEY.cart("cart_01"), checkoutMark())
    expect(await run(t, checkoutCart({ completed_at: CREATED }))).toBe("ok")
    expect(t.settings.get(OFF_MARK_KEY.cart("cart_01"))).toBe(checkoutMark())
    expect(t.settings.has(ON_SEEN_KEY.cart("cart_01"))).toBe(false)
  })

  it("the validate hook refuses (never fails open) when an on process cannot record that it saw the cart, before it decides", async () => {
    // after-payment would admit this cart, pre-payment would refuse it as unverified: the write comes first in both.
    for (const mode of ["after-payment", "pre-payment"] as const) {
      const t = hookEnv(mode)
      jest.spyOn(t.deps.offMarks!, "markCartSeenOn").mockRejectedValueOnce(new Error("db down"))
      expect(await run(t)).toMatch(/temporarily unavailable/)
    }
  })

  function convert(container: unknown, status: number, params: Record<string, string> = { id: "order_01" }) {
    const res = Object.assign(new EventEmitter(), { statusCode: status })
    const next = jest.fn()
    return Promise.resolve(draftConvertOffMark({ scope: container, params } as any, res as any, next)).then(() => ({ res, next }))
  }
  const flush = () => new Promise((r) => setImmediate(r))

  it("the convert-to-order middleware in mode off marks the order once the route answered 2xx", async () => {
    const t = hookEnv("off")
    const ok = await convert(t.container, 200)
    expect(ok.next).toHaveBeenCalledWith()
    expect(t.settings.size).toBe(0)
    ok.res.emit("finish")
    await flush()
    expect(parseOffMark(t.settings.get(OFF_MARK_KEY.order("order_01")))).toMatchObject({ mode: "off", source: "draft_order", order_id: "order_01" })
    const failed = await convert(t.container, 400, { id: "order_02" })
    failed.res.emit("finish")
    await flush()
    expect(t.settings.has(OFF_MARK_KEY.order("order_02"))).toBe(false)
  })

  it("the convert-to-order middleware in any other mode writes nothing", async () => {
    for (const mode of ["pre-payment", "after-payment"] as const) {
      const t = hookEnv(mode)
      const r = await convert(t.container, 200)
      expect(r.next).toHaveBeenCalledWith()
      expect(r.res.listenerCount("finish")).toBe(0)
      r.res.emit("finish")
      await flush()
      expect(t.settings.size).toBe(0)
    }
    // No plugin: the conversion is never in the way.
    const bare = await convert(fakeContainer().container, 200)
    expect(bare.next).toHaveBeenCalledWith()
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

describe("processes in different modes completing one cart (a rolling restart; Medusa's default lock is per process)", () => {
  /** One process: its own deps (its mode) over the one settings table every process shares. */
  function processOf(mode: "off" | "pre-payment" | "after-payment", table: Map<string, string>) {
    const { deps } = fakeDeps(fakeAgeCheck().client, { options: { mode }, settings: table })
    const complete = (cart = checkoutCart()) => {
      const env = fakeContainer([], { carts: [cart] })
      env.registry.navexa_agecheck = { deps: () => deps }
      return agecheckValidateCompleteCart({ input: { id: cart.id }, cart }, { container: env.container }).then(
        () => "ok",
        (e: Error) => e.message
      )
    }
    return { deps, complete }
  }
  const markAt = (table: Map<string, string>) => new Date(parseOffMark(table.get(OFF_MARK_KEY.cart("cart_01")))!.at).getTime()

  it("an off process's mark written after an after-payment process admitted the cart exempts neither order that process places", async () => {
    const table = new Map<string, string>()
    const on = processOf("after-payment", table)
    const off = processOf("off", table)
    // B (after-payment, checks on) admits the cart; A (off) admits it too and marks it after B's check.
    expect(await on.complete()).toBe("ok")
    expect(await off.complete()).toBe("ok")
    expect(table.has(ON_SEEN_KEY.cart("cart_01"))).toBe(true)
    const at = markAt(table)
    // B creates the order: before A's mark (A read its cart before B completed it), or just after it.
    for (const created of [at - 30e3, at, at + 1000]) {
      const order = untracked({ created_at: new Date(created).toISOString() })
      const env = fakeContainer([order])
      expect(await orderRequirement(env.container, on.deps, order)).toEqual({ guarded: true, tracked: false, staffOrder: false })
      // Its order.placed run processes it (0.1.1 before this fix skipped it as placed_while_off).
      expect(await attachAndRelease(env.container, "order_01", "placed", { deps: on.deps })).toBe("pending")
      expect(env.writes[0].metadata).toEqual({ agecheck_status: "held" })
    }
  })

  it("the same race with the mark written first: the on process's check voids it", async () => {
    const table = new Map<string, string>()
    const on = processOf("after-payment", table)
    const off = processOf("off", table)
    expect(await off.complete()).toBe("ok")
    expect(await on.complete()).toBe("ok")
    const order = untracked({ created_at: new Date(markAt(table) + 2000).toISOString() })
    expect(await orderRequirement(fakeContainer([order]).container, on.deps, order)).toMatchObject({ guarded: true, tracked: false })
  })

  it("a cart a pre-payment server refused, then completed by an off worker's payment webhook, is held and alerted once, also after the worker is fixed", async () => {
    const table = new Map<string, string>()
    const server = processOf("pre-payment", table)
    const worker = processOf("off", table)
    expect(await server.complete()).toBe("This order has not been age-verified. Please confirm you are 21 or older and try again.")
    expect(await worker.complete()).toBe("ok")
    // The worker places the order right after its own mark: the time rule alone would accept it.
    const order = untracked({ created_at: new Date(markAt(table) + 2000).toISOString() })
    expect(validOffMark({ cart: table.get(OFF_MARK_KEY.cart("cart_01")) }, { id: order.id, cart_id: "cart_01", created_at: order.created_at })).toBe(true)
    const fixed = processOf("pre-payment", table)
    const env = fakeContainer([order])
    expect(await orderRequirement(env.container, fixed.deps, order)).toEqual({ guarded: true, tracked: false, staffOrder: false })
    const pg = pgOver([scanRow(order)])
    const later = new Date(new Date(order.created_at as string).getTime() + 60 * 60e3)
    expect(await alertUntrackedOrders(env.container, fixed.deps, pg, later)).toEqual({ scanned: 1, alerted: 1, error: 0 })
    expect(env.alerts()).toEqual([expect.objectContaining({ reason: "untracked_order", order_id: "order_01" })])
    expect(table.has(UNTRACKED_ALERTED_KEY("order_01"))).toBe(true)
  })

  const DAY = 86400e3
  const REFUSED = "This order has not been age-verified. Please confirm you are 21 or older and try again."
  const seenAt = (table: Map<string, string>) => new Date(JSON.parse(table.get(ON_SEEN_KEY.cart("cart_01"))!).at).getTime()
  /** The order an off worker places from cart_01 right after its mark, and a container that serves it to the guards. */
  function placedAfterMark(table: Map<string, string>, deps: ReturnType<typeof processOf>["deps"]) {
    const order = untracked({ created_at: new Date(markAt(table) + 1000).toISOString() })
    const env = fakeContainer([order], { carts: [checkoutCart()] })
    env.registry.navexa_agecheck = { deps: () => deps }
    return { order, env }
  }
  const HELD = { guarded: true, tracked: false, staffOrder: false }

  it("a cart a pre-payment server refused and an off worker completed stays held when the sweep deletes its on_seen row: the cart's mark goes first", async () => {
    const table = new Map<string, string>()
    const server = processOf("pre-payment", table)
    const worker = processOf("off", table)
    expect(await server.complete()).toBe(REFUSED)
    expect(await worker.complete()).toBe("ok")
    const { order, env } = placedAfterMark(table, server.deps)
    const sweep = (at: number, rows: ScanRow[] = []) => sweepHeldOrders(env.container, server.deps, pgOver(rows), new Date(at))
    // Day 29: the row stays.
    expect(await sweep(seenAt(table) + (ON_SEEN_TTL_DAYS - 1) * DAY)).toMatchObject({ error: 0, on_seen_deleted: 0 })
    expect(await orderRequirement(env.container, server.deps, order)).toEqual(HELD)
    // Day 31: the row goes, and the cart's mark with it (before it).
    expect(await sweep(seenAt(table) + (ON_SEEN_TTL_DAYS + 1) * DAY)).toMatchObject({ error: 0, on_seen_deleted: 1 })
    expect(table.has(ON_SEEN_KEY.cart("cart_01"))).toBe(false)
    expect(table.has(OFF_MARK_KEY.cart("cart_01"))).toBe(false)
    // The order is still held: not exempt, not cleared, the fulfilment block refuses it, the panel calls it untracked.
    expect(await orderRequirement(env.container, server.deps, order)).toEqual(HELD)
    expect(await orderHoldState(env.container, server.deps, "order_01")).toEqual({ cleared: false, status: "held", reason: null, guarded: true })
    const blocked = await call(fulfilmentGuard, env.container, "/admin/orders/order_01/fulfillments", { id: "order_01" })
    expect(blocked.res.statusCode).toBe(409)
    expect(blocked.res.body).toMatchObject({ code: "agecheck_held", status: "held" })
    expect(await attachAndRelease(env.container, "order_01", "sweep", { deps: server.deps })).toBe("pending")
    // The deletion came before the untracked scan reached the order: the next scan still alerts it.
    const scan = fakeContainer([untracked({ created_at: order.created_at })])
    const at = new Date(new Date(order.created_at as string).getTime() + 32 * DAY)
    expect(await alertUntrackedOrders(scan.container, server.deps, pgOver([scanRow(order)]), at)).toEqual({ scanned: 1, alerted: 1, error: 0 })
    expect(scan.alerts()).toEqual([expect.objectContaining({ reason: "untracked_order", order_id: "order_01" })])
  })

  it("the sweep counts 30 days from the cart's last sighting by a process with checks on, not its first", async () => {
    const table = new Map<string, string>()
    const server = processOf("pre-payment", table)
    const worker = processOf("off", table)
    // First refused 29 days ago (the first row), refused again now, then completed by an off worker.
    await recordCartSeenOn(server.deps, "cart_01", new Date(Date.now() - (ON_SEEN_TTL_DAYS - 1) * DAY))
    expect(await server.complete()).toBe(REFUSED)
    expect(await worker.complete()).toBe("ok")
    const { order, env } = placedAfterMark(table, server.deps)
    expect(seenAt(table)).toBeGreaterThan(Date.now() - 60e3)
    // Two days on, 31 days after the first sighting: the row stays (it was rewritten now), so does the hold.
    const sweep = (at: number) => sweepHeldOrders(env.container, server.deps, pgOver([]), new Date(at))
    expect(await sweep(Date.now() + 2 * DAY)).toMatchObject({ error: 0, on_seen_deleted: 0 })
    expect(table.has(OFF_MARK_KEY.cart("cart_01"))).toBe(true)
    expect(await orderRequirement(env.container, server.deps, order)).toEqual(HELD)
    // 31 days after the last sighting: row and mark go, and the order is still held.
    expect(await sweep(seenAt(table) + (ON_SEEN_TTL_DAYS + 1) * DAY)).toMatchObject({ error: 0, on_seen_deleted: 1 })
    expect(table.has(OFF_MARK_KEY.cart("cart_01"))).toBe(false)
    expect(await orderRequirement(env.container, server.deps, order)).toEqual(HELD)
    expect((await orderHoldState(env.container, server.deps, "order_01"))?.cleared).toBe(false)
  })

  it("an off process alone (every process off, then on) still exempts the order it placed", async () => {
    const table = new Map<string, string>()
    const off = processOf("off", table)
    expect(await off.complete()).toBe("ok")
    const order = untracked({ created_at: new Date(markAt(table) + 2000).toISOString() })
    const on = processOf("pre-payment", table)
    expect(await orderRequirement(fakeContainer([order]).container, on.deps, order)).toEqual({ guarded: false, reason: "placed_while_off" })
  })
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

function guardEnv(orders = [untracked()], options: Record<string, unknown> = {}) {
  const e = fakeContainer(orders, { carts: [checkoutCart()] })
  const { deps, settings } = fakeDeps(fakeAgeCheck().client, { options })
  e.registry.navexa_agecheck = { deps: () => deps }
  return { ...e, deps, settings }
}

describe("fail closed: a forged mark never exempts", () => {
  const claim = { agecheck_placed_while_off: checkoutMark() }

  it("the guarded routes refuse writing a mark-like agecheck_* key on a cart, an order or a draft", async () => {
    const e = guardEnv()
    expect((await call(storeCartGuard, e.container, "/store/carts/cart_01", { id: "cart_01" }, { metadata: claim })).res.statusCode).toBe(400)
    expect((await call(storeCartGuard, e.container, "/store/carts", {}, { metadata: claim })).res.statusCode).toBe(400)
    const order = await call(adminOrderUpdateGuard, e.container, "/admin/orders/order_01", { id: "order_01" }, { metadata: claim })
    expect(order.res.statusCode).toBe(409)
    expect(order.res.body).toMatchObject({ code: "agecheck_metadata_locked", keys: ["agecheck_placed_while_off"] })
    expect((await call(adminDraftOrderGuard, e.container, "/admin/draft-orders", {}, { metadata: claim })).res.statusCode).toBe(409)
    // The checkout check refuses a cart carrying one, in every mode.
    for (const mode of ["off", "pre-payment", "after-payment"] as const) {
      const { deps } = fakeDeps(fakeAgeCheck().client, { options: { mode } })
      expect(await decideCheckout({ cart: checkoutCart({ metadata: claim }), deps, allPickup: false, now: NOW })).toEqual({ ok: false, reason: "unverified" })
    }
  })

  it("the fulfilment block holds an untracked order whose mark is only in metadata, and lets a marked one through", async () => {
    const forged = guardEnv([untracked({ metadata: claim })])
    const r = await call(fulfilmentGuard, forged.container, "/admin/orders/order_01/fulfillments", { id: "order_01" })
    expect(r.res.statusCode).toBe(409)
    expect(r.res.body).toMatchObject({ code: "agecheck_held", status: "held" })

    const marked = guardEnv()
    marked.settings.set(OFF_MARK_KEY.cart("cart_01"), checkoutMark())
    expect((await call(fulfilmentGuard, marked.container, "/admin/orders/order_01/fulfillments", { id: "order_01" })).passed).toBe(true)
    // A mark written by an on process (impossible through the store) or for another order is refused.
    const wrong = guardEnv()
    wrong.settings.set(OFF_MARK_KEY.cart("cart_01"), checkoutMark({ mode: "pre-payment" }))
    wrong.settings.set(OFF_MARK_KEY.order("order_01"), draftMark("order_02"))
    expect((await call(fulfilmentGuard, wrong.container, "/admin/orders/order_01/fulfillments", { id: "order_01" })).res.statusCode).toBe(409)
  })

  it("the fulfilment block answers 503 when the mark cannot be read", async () => {
    const e = guardEnv()
    jest.spyOn(e.deps.offMarks!, "find").mockRejectedValueOnce(new Error("db down"))
    expect((await call(fulfilmentGuard, e.container, "/admin/orders/order_01/fulfillments", { id: "order_01" })).res.statusCode).toBe(503)
  })
})

describe("the release run and the admin view", () => {
  it("leaves a marked order alone, and processes an untracked one without a mark (0.1.0 behaviour)", async () => {
    const marked = guardEnv()
    marked.settings.set(OFF_MARK_KEY.cart("cart_01"), checkoutMark())
    const ac = fakeAgeCheck()
    expect(await attachAndRelease(marked.container, "order_01", "placed", { deps: marked.deps })).toBe("skipped")
    expect(marked.writes).toEqual([])

    const bare = fakeContainer([untracked()])
    const { deps } = fakeDeps(ac.client, { options: { mode: "after-payment" } })
    expect(await attachAndRelease(bare.container, "order_01", "placed", { deps })).toBe("pending")
    expect(bare.writes[0].metadata).toEqual({ agecheck_status: "held" })
  })

  it("the summary flags an untracked guarded order (the Retry clearance hint), never a tracked or canceled one", () => {
    const pre = { mode: "pre-payment" as const }
    const s = agecheckSummary({ status: "pending", metadata: {} }, { guarded: true, tracked: false, staffOrder: false }, pre, false)!
    expect(s).toMatchObject({ guarded: true, status: "held", untracked: true, retry: { allowed: true, refusal: null } })
    expect(agecheckSummary({ metadata: { agecheck_status: "held" } }, { guarded: true, tracked: true, staffOrder: false }, pre, false)!.untracked).toBe(false)
    expect(agecheckSummary({ status: "canceled", metadata: {} }, { guarded: true, tracked: false, staffOrder: false }, pre, false)!.untracked).toBe(false)
    expect(agecheckSummary({ metadata: {} }, { guarded: false, reason: "placed_while_off" }, pre, false)).toBeNull()
  })

  it("Retry clearance on an untracked checkout order starts its check without a validate_not_wired alert", async () => {
    const ac = fakeAgeCheck()
    const env = fakeContainer([untracked()])
    const { deps } = fakeDeps(ac.client)
    expect(await retryClearance(env.container, "order_01", "admin", { deps })).toBe("pending")
    expect(env.db.get("order_01")!.metadata).toMatchObject({ agecheck_status: "pending", agecheck_bound_by: "order" })
    expect(env.alerts().map((a) => a.reason)).not.toContain("validate_not_wired")
  })
})

describe("alertUntrackedOrders (release sweep)", () => {
  const order = (id: string, created_at: string, over: Record<string, unknown> = {}) => untracked({ id, created_at, cart: { id: `cart_${id}` }, ...over })
  const INSTALLED = new Date("2026-11-01T00:00:00Z")

  it("alerts once per guarded order with no AgeCheck state, skipping marked and exempt ones, and resumes where it stopped", async () => {
    const orders = [
      order("o1", "2026-11-25T08:00:00.000Z"),
      order("o2", "2026-11-25T08:00:01.000Z", { sales_channel_id: "sc_wholesale" }),
      order("o3", "2026-11-25T08:00:02.000Z"),
      order("o4", "2026-11-25T08:00:03.000Z", { cart: null }),
    ]
    const e = fakeContainer(orders)
    const { deps, settings } = fakeDeps(fakeAgeCheck().client, { options: { exemptSalesChannelIds: ["sc_wholesale"] }, installedAt: INSTALLED })
    settings.set(OFF_MARK_KEY.cart("cart_o3"), checkoutMark({ cart_id: "cart_o3", at: "2026-11-25T08:00:01.000Z" }))
    const pg = pgOver(orders.map((o) => scanRow(o)))

    // The exempt channel's order is left out by the query itself.
    expect(await alertUntrackedOrders(e.container, deps, pg, NOW)).toEqual({ scanned: 3, alerted: 2, error: 0 })
    const [, bindings] = pg.raw.mock.calls[0]
    expect(bindings).toEqual([INSTALLED.toISOString(), new Date(NOW.getTime() - UNTRACKED_GRACE_MINUTES * 60e3).toISOString(), INSTALLED.toISOString(), "", '["sc_wholesale"]', 100])
    expect(e.alerts()).toEqual([
      expect.objectContaining({ reason: "untracked_order", level: "error", order_id: "o1", extra: { created_at: "2026-11-25T08:00:00.000Z", staff_order: false } }),
      expect.objectContaining({ reason: "untracked_order", order_id: "o4", extra: expect.objectContaining({ staff_order: true }) }),
    ])
    expect(e.alerts()[0].message).toMatch(/press Retry clearance/)
    expect(JSON.parse(settings.get(UNTRACKED_CURSOR_SETTING)!)).toEqual({ updated_at: "2026-11-25T08:00:03.000Z", id: "o4" })
    expect([...settings.keys()].filter((k) => k.startsWith("untracked_alerted:")).sort()).toEqual([UNTRACKED_ALERTED_KEY("o1"), UNTRACKED_ALERTED_KEY("o4")])
    expect(settings.get(UNTRACKED_ALERTED_KEY("o1"))).toBe(NOW.toISOString())
    // The next sweep starts after the cursor: no order is alerted twice.
    expect(await alertUntrackedOrders(e.container, deps, pg, NOW)).toEqual({ scanned: 0, alerted: 0, error: 0 })
    expect(e.alerts()).toHaveLength(2)
  })

  it("alerts a draft converted without a mark after the scan passed its creation, once (the draft keeps its created_at)", async () => {
    const draft = order("d1", "2026-11-23T12:00:00.000Z", { cart: null })
    const regular = order("r1", "2026-11-24T12:00:00.000Z")
    const e = fakeContainer([draft, regular])
    const { deps } = fakeDeps(fakeAgeCheck().client, { installedAt: INSTALLED })
    // The draft is not an order yet: the query leaves it out (is_draft_order).
    const rows = [scanRow(regular)]
    const pg = pgOver(rows)
    expect(await alertUntrackedOrders(e.container, deps, pg, NOW)).toEqual({ scanned: 1, alerted: 1, error: 0 })
    // Converted later in mode off without a mark (host code calling convertDraftOrderWorkflow, a lost
    // mark write) or while on with a failed order.placed run: status and is_draft_order change, so
    // updated_at moves; created_at does not.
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
    const load = jest.spyOn(deps.untrackedAlerts!, "has")
    expect(await alertUntrackedOrders(e.container, deps, pg, NOW)).toEqual({ scanned: 2, alerted: 0, error: 0 })
    expect(load.mock.calls.map(([id]) => id)).toEqual(["o1", "o2"])
    expect(e.alerts().map((a) => a.order_id)).toEqual(["o1"])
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
    jest.spyOn(deps.offMarks!, "find").mockRejectedValueOnce(new Error("db down"))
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

  it("does nothing while mode is off, so the cursor never passes orders the mode will hold once it is back on", async () => {
    const orders = [order("o1", "2026-11-25T08:00:00.000Z")]
    const e = fakeContainer(orders)
    const { deps, settings } = fakeDeps(fakeAgeCheck().client, { options: { mode: "off" } })
    const pg = pgOver(orders.map((o) => scanRow(o)))
    expect(await alertUntrackedOrders(e.container, deps, pg, NOW)).toEqual({ scanned: 0, alerted: 0, error: 0 })
    expect(pg.raw).not.toHaveBeenCalled()
    expect(settings.size).toBe(0)
  })

  it("the sweep deletes on_seen rows last written more than ON_SEEN_TTL_DAYS ago, each with its cart's off mark, and keeps newer ones", async () => {
    const e = fakeContainer([])
    const { deps, settings } = fakeDeps(fakeAgeCheck().client)
    const day = 86400e3
    settings.set(ON_SEEN_KEY.cart("cart_old"), JSON.stringify(newOnSeen("pre-payment", new Date(NOW.getTime() - (ON_SEEN_TTL_DAYS + 1) * day))))
    settings.set(ON_SEEN_KEY.cart("cart_new"), JSON.stringify(newOnSeen("pre-payment", new Date(NOW.getTime() - (ON_SEEN_TTL_DAYS - 1) * day))))
    for (const cart of ["cart_old", "cart_new", "cart_unseen"]) settings.set(OFF_MARK_KEY.cart(cart), checkoutMark({ cart_id: cart }))
    settings.set(OFF_MARK_KEY.order("order_09"), draftMark("order_09"))
    const counts = await sweepHeldOrders(e.container, deps, pgOver([]), NOW)
    expect(counts).toMatchObject({ error: 0, on_seen_deleted: 1 })
    expect(settings.has(ON_SEEN_KEY.cart("cart_old"))).toBe(false)
    expect(settings.has(OFF_MARK_KEY.cart("cart_old"))).toBe(false)
    expect(settings.has(ON_SEEN_KEY.cart("cart_new"))).toBe(true)
    // A mark whose cart's row stays, a mark on a cart no process with checks on saw, a draft's mark: kept.
    expect(settings.has(OFF_MARK_KEY.cart("cart_new"))).toBe(true)
    expect(settings.has(OFF_MARK_KEY.cart("cart_unseen"))).toBe(true)
    expect(settings.has(OFF_MARK_KEY.order("order_09"))).toBe(true)
    // The mark store fails: the sweep counts an error and carries on.
    jest.spyOn(deps.offMarks!, "deleteSeenOlderThan").mockRejectedValueOnce(new Error("db down"))
    expect(await sweepHeldOrders(e.container, deps, pgOver([]), NOW)).toMatchObject({ error: 1 })
    expect(ON_SEEN_TTL_DAYS).toBe(CART_CHECK_TTL_DAYS)
  })
})
