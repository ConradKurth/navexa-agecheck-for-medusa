const cancelRun = jest.fn(async () => ({}))
jest.mock("@medusajs/medusa/core-flows", () => ({
  cancelOrderWorkflow: jest.fn(() => ({ run: cancelRun })),
}))

import { AgeCheckError } from "../client"
import { shipToHash } from "../address"
import {
  attachAndRelease,
  isOrderLockTimeout,
  markHoldStale,
  markSweepExpired,
  releaseIfCleared,
  resetNotWiredAlert,
  retryClearance,
  retryStateRefusal,
} from "../release"
import { foreignAgeCheckKeys, isAgeCheckCleared } from "../order-metadata"
import { checkoutOrder, fakeAgeCheck, fakeContainer, fakeDeps, SHIP_TO, SHIPPING } from "./fake-agecheck"

// Ported from Zavro's release.unit.spec.ts and extended: release records AgeCheck's answer in order
// metadata, "cleared" exactly once (clearance is single-use), a persisted GetClearance key so a lost
// write replays CLEARED, the merchant's own keys untouched; plus the plugin's binding (checkout row
// or order-bound create), emailed links, and the denied-orders policy.

const NOW = () => new Date("2026-11-25T12:00:00Z")

beforeEach(() => {
  cancelRun.mockClear()
  resetNotWiredAlert()
})

/** An order already bound to acv_1 (AttachOrder done) in the given AgeCheck state. */
function boundOrder(state: Parameters<typeof fakeAgeCheck>[0]["state"], metadata: Record<string, unknown> = {}, options = {}) {
  const ac = fakeAgeCheck({ id: "acv_1", state, orderId: "order_01", shipTo: JSON.stringify(SHIP_TO) })
  const env = fakeContainer([checkoutOrder({ agecheck_verification_id: "acv_1", agecheck_attached_at: "2026-11-25T11:00:00Z", ...metadata })])
  const { deps } = fakeDeps(ac.client, { options })
  const opts = { deps, now: NOW }
  return { ...ac, ...env, deps, opts, meta: () => env.db.get("order_01")!.metadata! }
}

describe("releaseIfCleared", () => {
  it("clears exactly once, emits agecheck.order_status_changed, and keeps the merchant's keys", async () => {
    const t = boundOrder("passed")
    expect(await releaseIfCleared(t.container, "order_01", "placed", t.opts)).toBe("cleared")
    expect(t.meta()).toMatchObject({ agecheck_status: "cleared", agecheck_cleared_at: "2026-11-25T12:00:00.000Z", on_hold: true, tags: ["vip"] })
    expect(t.client.getClearance).toHaveBeenCalledTimes(1)
    expect(t.client.getClearance.mock.calls[0][0]).toMatchObject({ orderExternalId: "order_01", shipTo: SHIP_TO })
    expect(t.events.filter((e) => e.name !== "agecheck.alert")).toEqual([
      { name: "agecheck.order_status_changed", data: { order_id: "order_01", status: "cleared", reason: null } },
    ])
    for (const w of t.writes) expect(Object.keys(w.metadata).every((k) => k.startsWith("agecheck_"))).toBe(true)
  })

  it("emits core order.updated too with emitOrderUpdated (Zavro/Navexa)", async () => {
    const t = boundOrder("passed", {}, { emitOrderUpdated: true })
    await releaseIfCleared(t.container, "order_01", "placed", t.opts)
    expect(t.events.map((e) => e.name)).toEqual(["agecheck.order_status_changed", "order.updated"])
  })

  it("on an already cleared order never calls GetClearance", async () => {
    const t = boundOrder("passed", { agecheck_status: "cleared", agecheck_cleared_at: "2026-11-25T11:30:00.000Z" }, { emitOrderUpdated: true })
    expect(await releaseIfCleared(t.container, "order_01", "webhook:evt_1", t.opts)).toBe("already_cleared")
    expect(t.client.getClearance).not.toHaveBeenCalled()
    expect(t.writes).toEqual([])
    expect(t.events).toEqual([{ name: "order.updated", data: { id: "order_01" } }])
  })

  it("persists the clearance key before asking, and a lost CLEARED write replays CLEARED on retry", async () => {
    const ac = fakeAgeCheck({ id: "acv_1", state: "passed", orderId: "order_01", shipTo: JSON.stringify(SHIP_TO) })
    let failCleared = true
    const env = fakeContainer([checkoutOrder({ agecheck_verification_id: "acv_1", agecheck_attached_at: "2026-11-25T11:00:00Z" })], {
      failWrite: (patch) => patch.agecheck_status === "cleared" && failCleared,
    })
    const { deps } = fakeDeps(ac.client)
    const opts = { deps, now: NOW }
    await expect(releaseIfCleared(env.container, "order_01", "placed", opts)).rejects.toThrow("database unavailable")
    const persisted = env.db.get("order_01")!.metadata!.agecheck_clearance_key
    expect(persisted).toMatch(/^clr:order_01:/)
    expect(env.db.get("order_01")!.metadata!.agecheck_status).toBe("held")
    failCleared = false
    expect(await releaseIfCleared(env.container, "order_01", "sweep", opts)).toBe("cleared")
    expect(ac.client.getClearance.mock.calls.map(([req]: any[]) => req.idempotencyKey)).toEqual([persisted, persisted])
  })

  it("records HOLD as pending and rotates the key, so the next poll asks afresh", async () => {
    const t = boundOrder("doc_pending")
    expect(await releaseIfCleared(t.container, "order_01", "placed", t.opts)).toBe("pending")
    const first = t.client.getClearance.mock.calls[0][0].idempotencyKey
    expect(t.meta().agecheck_status).toBe("pending")
    const rotated = t.meta().agecheck_clearance_key
    expect(rotated).not.toBe(first)
    t.v.state = "passed"
    expect(await releaseIfCleared(t.container, "order_01", "webhook:evt_2", t.opts)).toBe("cleared")
    expect(t.client.getClearance.mock.calls[1][0].idempotencyKey).toBe(rotated)
    expect(t.meta().agecheck_status).toBe("cleared")
  })

  it("a ship-to edited after binding is denied ship_to_mismatch, stays held and is never canceled", async () => {
    const t = boundOrder("passed")
    t.db.get("order_01")!.shipping_address = { ...SHIPPING, address_1: "99 Other Rd" }
    expect(await releaseIfCleared(t.container, "order_01", "sweep", t.opts)).toBe("denied")
    expect(t.meta()).toMatchObject({ agecheck_status: "denied", agecheck_reason: "ship_to_mismatch" })
    expect(t.v.consumed).toBeFalsy()
    expect(cancelRun).not.toHaveBeenCalled()
  })

  it("DENIED replayed (this order's CLEARED answer was lost) releases it as cleared", async () => {
    const t = boundOrder("passed")
    t.v.consumed = true
    expect(await releaseIfCleared(t.container, "order_01", "sweep", t.opts)).toBe("cleared")
    expect(t.meta()).toMatchObject({ agecheck_status: "cleared", agecheck_replayed_at: "2026-11-25T12:00:00.000Z" })
  })

  it("a test-mode answer never ships, denies or rotates: held test_mode_clearance with an alert", async () => {
    const t = boundOrder("passed")
    t.v.livemode = false
    expect(await releaseIfCleared(t.container, "order_01", "sweep", t.opts)).toBe("held")
    expect(t.meta()).toMatchObject({ agecheck_status: "held", agecheck_reason: "test_mode_clearance" })
    expect(t.alerts().map((a) => a.reason)).toEqual(["test_mode_clearance"])
  })

  it("allowTestRelease (outside production) releases on a test-mode CLEARED", async () => {
    const t = boundOrder("passed", {}, { allowTestRelease: true })
    t.v.livemode = false
    expect(await releaseIfCleared(t.container, "order_01", "sweep", t.opts)).toBe("cleared")
  })

  it("an INVALID_ARGUMENT clearance (ship-to changed mid-poll) parks the order for review", async () => {
    const t = boundOrder("passed")
    t.client.getClearance.mockRejectedValueOnce(new AgeCheckError("invalid_argument", "bad", 400, "GetClearance"))
    expect(await releaseIfCleared(t.container, "order_01", "sweep", t.opts)).toBe("held")
    expect(t.meta().agecheck_reason).toBe("clearance_rejected")
  })

  it("a refused RPC records release_error once and alerts with the code and rpc; an outage only rethrows", async () => {
    const t = boundOrder("passed")
    t.client.getClearance.mockRejectedValue(new AgeCheckError("permission_denied", "no scope", 403, "GetClearance"))
    await expect(releaseIfCleared(t.container, "order_01", "sweep", t.opts)).rejects.toThrow("no scope")
    await expect(releaseIfCleared(t.container, "order_01", "sweep", t.opts)).rejects.toThrow("no scope")
    expect(t.meta().agecheck_reason).toBe("release_error")
    expect(t.alerts().filter((a) => a.reason === "release_error")).toHaveLength(1)
    expect(t.alerts()[0]).toMatchObject({ code: "permission_denied", rpc: "GetClearance", order_id: "order_01" })

    const u = boundOrder("passed")
    u.client.getClearance.mockRejectedValue(new AgeCheckError("unavailable", "down", 503, "GetClearance"))
    await expect(releaseIfCleared(u.container, "order_01", "sweep", u.opts)).rejects.toThrow("down")
    expect(u.meta().agecheck_reason).toBeUndefined()
  })

  it("skips a canceled order, an exempt one, and an event naming another verification", async () => {
    const t = boundOrder("passed")
    t.db.get("order_01")!.status = "canceled"
    expect(await releaseIfCleared(t.container, "order_01", "webhook", t.opts)).toBe("skipped")
    const u = boundOrder("passed")
    expect(await releaseIfCleared(u.container, "order_01", "webhook", { ...u.opts, verificationId: "acv_other" })).toBe("skipped")
    expect(u.client.getClearance).not.toHaveBeenCalled()
  })
})

describe("denied orders (brief ruling: failed check = cancel + refund by default)", () => {
  it("a live not_verified denial cancels the order through the cancel-order workflow", async () => {
    const t = boundOrder("failed")
    expect(await releaseIfCleared(t.container, "order_01", "webhook", t.opts)).toBe("denied")
    expect(t.meta()).toMatchObject({ agecheck_status: "denied", agecheck_reason: "not_verified", agecheck_denial: "canceled" })
    expect(cancelRun).toHaveBeenCalledWith({ input: { order_id: "order_01" } })
  })

  it("deniedOrders hold keeps it held for staff", async () => {
    const t = boundOrder("failed", {}, { deniedOrders: "hold" })
    expect(await releaseIfCleared(t.container, "order_01", "webhook", t.opts)).toBe("denied")
    expect(t.meta().agecheck_denial).toBe("held")
    expect(cancelRun).not.toHaveBeenCalled()
  })

  it("a test-mode denial is never canceled automatically", async () => {
    const t = boundOrder("failed", {}, { allowTestRelease: false })
    t.v.livemode = false
    expect(await releaseIfCleared(t.container, "order_01", "webhook", t.opts)).toBe("held")
    expect(cancelRun).not.toHaveBeenCalled()
  })

  it("even with allowTestRelease, a test-mode denial is recorded but never cancels (no money moves on a test answer)", async () => {
    const t = boundOrder("failed", {}, { allowTestRelease: true })
    t.v.livemode = false
    expect(await releaseIfCleared(t.container, "order_01", "webhook", t.opts)).toBe("denied")
    expect(t.meta().agecheck_denial).toBe("held")
    expect(cancelRun).not.toHaveBeenCalled()
  })

  it("a failed cancel is recorded and alerted, and the order stays denied", async () => {
    const t = boundOrder("failed")
    cancelRun.mockRejectedValueOnce(new Error("payment provider down"))
    expect(await releaseIfCleared(t.container, "order_01", "webhook", t.opts)).toBe("denied")
    expect(t.meta().agecheck_denial).toBe("cancel_failed")
    expect(t.alerts().map((a) => a.reason)).toContain("denied_cancel_failed")
  })
})

describe("attachAndRelease: binding", () => {
  it("binds the checkout pass found by the order's cart and ship-to, attaches it, and clears", async () => {
    const ac = fakeAgeCheck({ id: "acv_1", state: "passed", intendedShipTo: JSON.stringify(SHIP_TO) })
    const env = fakeContainer([checkoutOrder()])
    const hash = shipToHash("cart_01", SHIP_TO)
    const { deps } = fakeDeps(ac.client, {
      rows: [{ id: "accc_1", cart_id: "cart_01", ship_to_hash: hash, verification_id: "acv_1", status: "passed", pass_class: "PASS_CLASS_DOC_ONLY", livemode: true, start_count: 0, passed_at: new Date() }],
    })
    expect(await attachAndRelease(env.container, "order_01", "placed", { deps, now: NOW })).toBe("cleared")
    expect(ac.client.attachOrder).toHaveBeenCalledWith({ idempotencyKey: "ao:order_01", verificationId: "acv_1", orderExternalId: "order_01", shipTo: SHIP_TO })
    expect(env.db.get("order_01")!.metadata).toMatchObject({
      agecheck_status: "cleared",
      agecheck_verification_id: "acv_1",
      agecheck_bound_by: "checkout",
      agecheck_attached_at: "2026-11-25T12:00:00.000Z",
    })
    expect(ac.client.createVerification).not.toHaveBeenCalled()
  })

  it("a ship-to changed since the checkout pass is held for review (AttachOrder ship_to_changed)", async () => {
    const other = { ...SHIP_TO, line1: "1 Elsewhere" }
    const ac = fakeAgeCheck({ id: "acv_1", state: "passed", intendedShipTo: JSON.stringify(other) })
    const env = fakeContainer([checkoutOrder({ agecheck_verification_id: "acv_1", agecheck_bound_by: "checkout" })])
    const { deps } = fakeDeps(ac.client)
    expect(await attachAndRelease(env.container, "order_01", "placed", { deps, now: NOW })).toBe("held")
    expect(env.db.get("order_01")!.metadata!.agecheck_reason).toBe("invalid_ship_to")
  })

  it("without a checkout row starts an order-bound check (REQUIRED name check, billing email) and emails a link", async () => {
    const ac = fakeAgeCheck()
    const env = fakeContainer([checkoutOrder({}, { metadata: {} })])
    const { deps } = fakeDeps(ac.client, { options: { mode: "after-payment" } })
    expect(await attachAndRelease(env.container, "order_01", "placed", { deps, now: NOW })).toBe("pending")
    const req = ac.client.createVerification.mock.calls[0][0]
    expect(req).toMatchObject({
      idempotencyKey: "ov:order_01",
      orderExternalId: "order_01",
      shipTo: SHIP_TO,
      documentNameCheck: "DOCUMENT_NAME_CHECK_REQUIRED",
      identity: { name: "Ada Lovelace", email: "ada@example.com", residentialAddress: SHIP_TO },
      returnUrl: "https://shop.example/",
    })
    expect(req.identity.dob).toBeUndefined()
    // A guest order sends no customer_ref.
    expect(req.customerRef).toBeUndefined()
    expect(ac.client.attachOrder).not.toHaveBeenCalled()
    expect(ac.links).toHaveLength(1)
    expect(ac.links[0].idempotencyKey).toMatch(/^vl:acv_100:/)
    expect(env.db.get("order_01")!.metadata).toMatchObject({
      agecheck_status: "pending",
      agecheck_verification_id: "acv_100",
      agecheck_bound_by: "order",
      agecheck_link_state: "sent",
      agecheck_link_id: "acl_1",
    })
    // The held stamp was the run's first write, before any engine call.
    expect(env.writes[0].metadata).toEqual({ agecheck_status: "held" })
  })

  it("sends customer_ref only for an account customer", async () => {
    const ac = fakeAgeCheck()
    const env = fakeContainer([checkoutOrder({}, { metadata: {}, customer: { id: "cus_1", has_account: true } })])
    const { deps } = fakeDeps(ac.client, { options: { mode: "after-payment" } })
    await attachAndRelease(env.container, "order_01", "placed", { deps, now: NOW })
    expect(ac.client.createVerification.mock.calls[0][0].customerRef).toBe("cus_1")
  })

  it("a staff order (no cart) is held and checked by default (staffOrders hold), exempt with staffOrders exempt", async () => {
    const ac = fakeAgeCheck()
    const env = fakeContainer([checkoutOrder({}, { metadata: {}, cart: null })])
    const { deps } = fakeDeps(ac.client)
    expect(await attachAndRelease(env.container, "order_01", "placed", { deps, now: NOW })).toBe("pending")
    expect(env.db.get("order_01")!.metadata!.agecheck_bound_by).toBe("order")

    const ac2 = fakeAgeCheck()
    const env2 = fakeContainer([checkoutOrder({}, { metadata: {}, cart: null })])
    const { deps: deps2 } = fakeDeps(ac2.client, { options: { staffOrders: "exempt" } })
    expect(await attachAndRelease(env2.container, "order_01", "placed", { deps: deps2, now: NOW })).toBe("skipped")
    expect(env2.writes).toEqual([])
  })

  it("a pickup order, an exempt channel and an exempt metadata rule are skipped", async () => {
    const ac = fakeAgeCheck()
    const pickup = fakeContainer([checkoutOrder({}, { metadata: {}, shipping_methods: [{ shipping_option_id: "so_pickup" }] })])
    expect(await attachAndRelease(pickup.container, "order_01", "placed", { deps: fakeDeps(ac.client).deps })).toBe("skipped")
    const channel = fakeContainer([checkoutOrder({}, { metadata: {}, sales_channel_id: "sc_wholesale" })])
    expect(await attachAndRelease(channel.container, "order_01", "placed", { deps: fakeDeps(ac.client, { options: { exemptSalesChannelIds: ["sc_wholesale"] } }).deps })).toBe(
      "skipped"
    )
    const navexa = fakeContainer([checkoutOrder({}, { metadata: { source: "navexa" }, cart: null })])
    expect(
      await attachAndRelease(navexa.container, "order_01", "placed", { deps: fakeDeps(ac.client, { options: { exemptMetadata: [{ key: "source", equals: "navexa" }] } }).deps })
    ).toBe("skipped")
    expect(ac.client.createVerification).not.toHaveBeenCalled()
  })

  it("an order carrying agecheck keys stays guarded whatever the settings say (sticky)", async () => {
    const t = boundOrder("passed", {}, { mode: "off", exemptSalesChannelIds: ["sc_store"] })
    expect(await attachAndRelease(t.container, "order_01", "sweep", t.opts)).toBe("cleared")
  })

  it("orders created before the plugin was installed are left alone", async () => {
    const ac = fakeAgeCheck()
    const env = fakeContainer([checkoutOrder({}, { metadata: {}, created_at: "2025-12-01T00:00:00Z" })])
    expect(await attachAndRelease(env.container, "order_01", "placed", { deps: fakeDeps(ac.client).deps })).toBe("skipped")
  })

  it("a non-US ship-to is denied not_us and never canceled; no billing name parks the order", async () => {
    const ac = fakeAgeCheck()
    const env = fakeContainer([checkoutOrder({}, { metadata: {}, shipping_address: { ...SHIPPING, country_code: "ca", province: "on" } })])
    expect(await attachAndRelease(env.container, "order_01", "placed", { deps: fakeDeps(ac.client).deps })).toBe("denied")
    expect(env.db.get("order_01")!.metadata!.agecheck_reason).toBe("not_us")
    expect(cancelRun).not.toHaveBeenCalled()

    const noName = { ...SHIPPING, first_name: "", last_name: "" }
    const env2 = fakeContainer([checkoutOrder({}, { metadata: {}, billing_address: noName, shipping_address: { ...SHIPPING, first_name: "", last_name: "" } })])
    expect(await attachAndRelease(env2.container, "order_01", "placed", { deps: fakeDeps(ac.client, { options: { mode: "after-payment" } }).deps })).toBe("held")
    expect(env2.db.get("order_01")!.metadata!.agecheck_reason).toBe("no_billing_name")
  })

  it("an order-bound create AgeCheck rejects is parked create_rejected and the next attempt takes a new key", async () => {
    const ac = fakeAgeCheck()
    ac.client.createVerification.mockRejectedValueOnce(new AgeCheckError("invalid_argument", "identity.email", 400, "CreateVerification"))
    const env = fakeContainer([checkoutOrder({}, { metadata: {} })])
    const { deps } = fakeDeps(ac.client, { options: { mode: "after-payment" } })
    expect(await attachAndRelease(env.container, "order_01", "placed", { deps, now: NOW })).toBe("held")
    expect(env.db.get("order_01")!.metadata).toMatchObject({ agecheck_reason: "create_rejected", agecheck_create_attempt: "1" })
    expect(retryStateRefusal(env.db.get("order_01")!)).toBeNull()
    expect(await retryClearance(env.container, "order_01", "admin", { deps, now: NOW })).toBe("pending")
    expect(ac.client.createVerification.mock.calls[1][0].idempotencyKey).toBe("ov:order_01:1")
  })

  it("adopts the verification an order is already bound to (already_exists)", async () => {
    const ac = fakeAgeCheck({ id: "acv_9", state: "needs_doc", orderId: "order_01", shipTo: JSON.stringify(SHIP_TO) })
    const env = fakeContainer([checkoutOrder({}, { metadata: {} })])
    const { deps } = fakeDeps(ac.client, { options: { mode: "after-payment" } })
    expect(await attachAndRelease(env.container, "order_01", "placed", { deps, now: NOW })).toBe("pending")
    expect(env.db.get("order_01")!.metadata).toMatchObject({ agecheck_verification_id: "acv_9", agecheck_bound_by: "adopted" })
    // An adopted verification's name check is unknown: never emailed.
    expect(ac.links).toHaveLength(0)
  })

  it("alerts validate_not_wired once when a pre-payment checkout order has no pre-payment check at all", async () => {
    const ac = fakeAgeCheck()
    const env = fakeContainer([checkoutOrder({}, { metadata: {} }), checkoutOrder({}, { id: "order_02", metadata: {}, cart: { id: "cart_02" } })])
    const { deps } = fakeDeps(ac.client)
    await attachAndRelease(env.container, "order_01", "placed", { deps, now: NOW })
    await attachAndRelease(env.container, "order_02", "placed", { deps, now: NOW })
    expect(env.alerts().filter((a) => a.reason === "validate_not_wired")).toHaveLength(1)
  })
})

describe("emailed links", () => {
  it("a store-wide refusal (links off) is remembered, so the next order records it without asking", async () => {
    const ac = fakeAgeCheck()
    ac.client.sendVerificationLink.mockRejectedValue(
      new AgeCheckError("failed_precondition", "x", 400, "SendVerificationLink", "agecheck: verification links are not enabled")
    )
    const env = fakeContainer([checkoutOrder({}, { metadata: {} }), checkoutOrder({}, { id: "order_02", metadata: {} })])
    const { deps } = fakeDeps(ac.client, { options: { mode: "after-payment" } })
    await attachAndRelease(env.container, "order_01", "placed", { deps, now: NOW })
    await attachAndRelease(env.container, "order_02", "placed", { deps, now: NOW })
    expect(ac.client.sendVerificationLink).toHaveBeenCalledTimes(1)
    expect(env.db.get("order_01")!.metadata!.agecheck_link_state).toBe("links_off")
    expect(env.db.get("order_02")!.metadata!.agecheck_link_state).toBe("links_off")
    expect(env.alerts().filter((a) => a.reason === "links_blocked")).toHaveLength(1)
  })

  it("emailLinks false never calls SendVerificationLink", async () => {
    const ac = fakeAgeCheck()
    const env = fakeContainer([checkoutOrder({}, { metadata: {} })])
    const { deps } = fakeDeps(ac.client, { options: { mode: "after-payment", emailLinks: false } })
    await attachAndRelease(env.container, "order_01", "placed", { deps, now: NOW })
    expect(ac.client.sendVerificationLink).not.toHaveBeenCalled()
    expect(env.db.get("order_01")!.metadata!.agecheck_link_state).toBe("disabled")
  })

  it("a sent link is not sent again by later runs", async () => {
    const ac = fakeAgeCheck()
    const env = fakeContainer([checkoutOrder({}, { metadata: {} })])
    const { deps } = fakeDeps(ac.client, { options: { mode: "after-payment" } })
    await attachAndRelease(env.container, "order_01", "placed", { deps, now: NOW })
    await attachAndRelease(env.container, "order_01", "sweep", { deps, now: NOW })
    expect(ac.links).toHaveLength(1)
  })
})

describe("retryClearance", () => {
  it("re-asks under a fresh key for an order held for review, and refuses one that is not", async () => {
    const t = boundOrder("passed", { agecheck_reason: "release_error", agecheck_clearance_key: "clr:order_01:old" })
    expect(await retryClearance(t.container, "order_01", "admin", t.opts)).toBe("cleared")
    expect(t.client.getClearance.mock.calls[0][0].idempotencyKey).not.toBe("clr:order_01:old")
    const u = boundOrder("doc_pending", { agecheck_status: "pending" })
    expect(await retryClearance(u.container, "order_01", "admin", u.opts)).toBe("refused")
  })

  it("a denied ship_to_mismatch goes back to held and is asked again", async () => {
    const t = boundOrder("passed", { agecheck_status: "denied", agecheck_reason: "ship_to_mismatch" })
    expect(await retryClearance(t.container, "order_01", "admin", t.opts)).toBe("cleared")
  })

  it("retryStateRefusal", () => {
    expect(retryStateRefusal({ status: "canceled", metadata: {} })).toBe("order_canceled")
    expect(retryStateRefusal({ metadata: { agecheck_status: "cleared", agecheck_verification_id: "acv_1", agecheck_cleared_at: "x" } })).toBe("cleared")
    // A bare "cleared" AgeCheck never recorded retries (the run drops it first).
    expect(retryStateRefusal({ metadata: { agecheck_status: "cleared" } })).toBeNull()
    expect(retryStateRefusal({ metadata: {} })).toBeNull()
    expect(retryStateRefusal({ metadata: { agecheck_status: "held", agecheck_reason: "no_ship_to" } })).toBeNull()
    expect(retryStateRefusal({ metadata: { agecheck_status: "held", agecheck_sweep_expired_at: "x" } })).toBeNull()
    expect(retryStateRefusal({ metadata: { agecheck_status: "pending" } })).toBe("not_retryable")
    expect(retryStateRefusal({ metadata: { agecheck_status: "denied", agecheck_reason: "not_verified" } })).toBe("not_retryable")
  })
})

describe("foreign state (design 5.2 step 5, Woo Binding::forget_foreign)", () => {
  it("a bare agecheck_status cleared AgeCheck never wrote (a converted draft) is dropped, and the order is checked", async () => {
    const ac = fakeAgeCheck()
    const env = fakeContainer([checkoutOrder({}, { metadata: { agecheck_status: "cleared", note: "phone order" }, cart: null })])
    const { deps } = fakeDeps(ac.client)
    expect(await attachAndRelease(env.container, "order_01", "placed", { deps, now: NOW })).toBe("pending")
    expect(ac.client.createVerification).toHaveBeenCalledTimes(1)
    expect(ac.client.getClearance).toHaveBeenCalledTimes(1)
    expect(env.writes[0].metadata).toEqual({ agecheck_status: "" })
    expect(env.db.get("order_01")!.metadata).toMatchObject({ agecheck_status: "pending", agecheck_bound_by: "order", note: "phone order" })
    expect(env.alerts().find((a) => a.reason === "foreign_state")).toMatchObject({ level: "warning", order_id: "order_01", extra: { keys: ["agecheck_status"] } })
  })

  it("a forged cleared state with cleared_at but no bound verification is dropped too", async () => {
    const ac = fakeAgeCheck()
    const forged = { agecheck_status: "cleared", agecheck_cleared_at: "2026-11-25T11:00:00Z", agecheck_attached_at: "x", agecheck_clearance_key: "clr:other" }
    const env = fakeContainer([checkoutOrder({}, { metadata: forged, cart: null })])
    const { deps } = fakeDeps(ac.client)
    expect(await attachAndRelease(env.container, "order_01", "placed", { deps, now: NOW })).toBe("pending")
    expect(env.writes[0].metadata).toEqual({ agecheck_attached_at: "", agecheck_cleared_at: "", agecheck_clearance_key: "", agecheck_status: "" })
    expect(ac.client.getClearance.mock.calls[0][0].idempotencyKey).not.toBe("clr:other")
  })

  it("a bound order whose cleared lacks agecheck_cleared_at is asked again (GetClearance decides)", async () => {
    const t = boundOrder("passed", { agecheck_status: "cleared" })
    expect(await releaseIfCleared(t.container, "order_01", "webhook", t.opts)).toBe("cleared")
    expect(t.client.getClearance).toHaveBeenCalledTimes(1)
    expect(t.meta()).toMatchObject({ agecheck_status: "cleared", agecheck_cleared_at: "2026-11-25T12:00:00.000Z" })
  })

  it("an exempt order whose only agecheck key was foreign is skipped once it is dropped", async () => {
    const ac = fakeAgeCheck()
    const env = fakeContainer([checkoutOrder({}, { metadata: { agecheck_status: "cleared" }, cart: null })])
    const { deps } = fakeDeps(ac.client, { options: { staffOrders: "exempt" } })
    expect(await attachAndRelease(env.container, "order_01", "placed", { deps, now: NOW })).toBe("skipped")
    expect(env.db.get("order_01")!.metadata).toEqual({})
    expect(ac.client.createVerification).not.toHaveBeenCalled()
  })

  it("foreignAgeCheckKeys keeps what a run records before binding and every key of a bound order", () => {
    // The checkout stamp and the plugin's pre-binding state (create_rejected rotates the create key).
    expect(foreignAgeCheckKeys({ agecheck_status: "held" })).toEqual([])
    expect(
      foreignAgeCheckKeys({
        agecheck_status: "held",
        agecheck_reason: "create_rejected",
        agecheck_create_attempt: "1",
        agecheck_retried_by: "user_1",
        agecheck_retried_at: "x",
        agecheck_sweep_expired_at: "x",
        agecheck_shipment_reported_at: "x",
        agecheck_shipped_uncleared_at: "x",
      })
    ).toEqual([])
    expect(foreignAgeCheckKeys({ agecheck_status: "denied", agecheck_reason: "not_us" })).toEqual([])
    // Unbound: only a bound order can be pending, cleared, attached, linked or carry a clearance key.
    expect(foreignAgeCheckKeys({ agecheck_status: "pending", agecheck_bound_by: "checkout", agecheck_link_state: "sent", agecheck_denial: "canceled" })).toEqual([
      "agecheck_bound_by",
      "agecheck_denial",
      "agecheck_link_state",
      "agecheck_status",
    ])
    // Names the plugin never reads (Zavro's shadow keys) are left alone; empty values are no state.
    expect(foreignAgeCheckKeys({ agecheck_shadow_status: "x", agecheck_cleared_at: "" })).toEqual([])
    // Bound: everything stands, except a status the plugin never writes.
    const bound = { agecheck_verification_id: "acv_1", agecheck_attached_at: "x", agecheck_clearance_key: "k", agecheck_bound_by: "checkout" }
    for (const status of ["held", "pending", "denied"]) expect(foreignAgeCheckKeys({ ...bound, agecheck_status: status })).toEqual([])
    expect(foreignAgeCheckKeys({ ...bound, agecheck_status: "cleared", agecheck_cleared_at: "x" })).toEqual([])
    expect(foreignAgeCheckKeys({ ...bound, agecheck_status: "cleared" })).toEqual(["agecheck_status"])
    expect(foreignAgeCheckKeys({ ...bound, agecheck_status: "approved" })).toEqual(["agecheck_status"])
  })

  it("isAgeCheckCleared needs the status, the bound verification and agecheck_cleared_at", () => {
    expect(isAgeCheckCleared({ agecheck_status: "cleared", agecheck_verification_id: "acv_1", agecheck_cleared_at: "x" })).toBe(true)
    expect(isAgeCheckCleared({ agecheck_status: "cleared", agecheck_verification_id: "acv_1" })).toBe(false)
    expect(isAgeCheckCleared({ agecheck_status: "cleared", agecheck_cleared_at: "x" })).toBe(false)
    expect(isAgeCheckCleared({ agecheck_status: "pending", agecheck_verification_id: "acv_1", agecheck_cleared_at: "x" })).toBe(false)
    expect(isAgeCheckCleared(null)).toBe(false)
  })
})

describe("hold-stale, sweep-expired and the lock", () => {
  it("markHoldStale records once and alerts", async () => {
    const t = boundOrder("doc_pending")
    expect(await markHoldStale(t.container, "order_01", "webhook", { ...t.opts, pendingHours: 48 })).toBe("held")
    expect(await markHoldStale(t.container, "order_01", "webhook", { ...t.opts, pendingHours: 49 })).toBe("held")
    expect(t.alerts().filter((a) => a.reason === "hold_stale")).toHaveLength(1)
  })

  it("markSweepExpired stamps a held order once, never a cleared one", async () => {
    const t = boundOrder("doc_pending")
    expect(await markSweepExpired(t.container, "order_01", NOW(), 30)).toBe(true)
    expect(await markSweepExpired(t.container, "order_01", NOW(), 30)).toBe(false)
    const u = boundOrder("passed", { agecheck_status: "cleared", agecheck_cleared_at: "2026-11-25T11:30:00.000Z" })
    expect(await markSweepExpired(u.container, "order_01", NOW(), 30)).toBe(false)
  })

  it("two concurrent runs on one order serialize: one CLEARED, then already_cleared", async () => {
    const t = boundOrder("passed")
    const results = await Promise.all([
      attachAndRelease(t.container, "order_01", "placed", t.opts),
      releaseIfCleared(t.container, "order_01", "webhook", t.opts),
    ])
    expect(results.sort()).toEqual(["already_cleared", "cleared"])
    expect(t.client.getClearance).toHaveBeenCalledTimes(1)
  })

  it("isOrderLockTimeout reads the locking module's error", () => {
    expect(isOrderLockTimeout(new Error("Timed-out acquiring lock."))).toBe(true)
    expect(isOrderLockTimeout(new Error("other"))).toBe(false)
  })
})
