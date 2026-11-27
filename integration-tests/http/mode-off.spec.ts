// Mode "off" and back on (0.1.1). Boot 1 runs the store with mode "off" in its own processes through
// the Medusa CLI, as a deploy does: `medusa db:migrate`; `medusa exec` (a one-off script: seeds the
// store and places a checkout order through the workflows, no subscribers); then `medusa start`,
// where a shopper checks out over HTTP and staff convert a draft order. Each process in mode off marks
// the orders it places (the validate hook marks the cart, the convert-to-order route the order).
// Boot 2 is this suite's app on the same database with mode "pre-payment": the marked orders are not
// held (they ship, the release run leaves them alone, the panel warns they were never verified);
// an order an on process placed without a mark stays held, raises one untracked_order alert and
// shows the Retry clearance hint; an on checkout records that it saw the cart, which voids a mark an
// off process left on it, also after the sweep deletes the cart's on_seen row 30 days on; a draft
// converted in mode off by host code (no route, so no mark) after the sweep's scan passed its
// creation is still alerted, once.
process.env.AGECHECK_FIXTURE_MODE = "pre-payment"

import { mkdtempSync, readFileSync, rmSync } from "fs"
import os from "os"
import path from "path"
import axios from "axios"
import { Client } from "pg"
import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { agecheckDeps, attachAndRelease, orderHoldState } from "@navexa/agecheck-medusa"
import { sweepHeldOrders, UNTRACKED_ORDERS_SQL } from "../../src/lib/jobs"
import { validOffMark } from "../../src/lib/off-marks"
import {
  ADDRESS,
  adminHeaders,
  complete,
  decideOnHostedPage,
  mockPost,
  orderItems,
  orderMetadata,
  readyCart,
  refreshCheck,
  startCheck,
  startMock,
  stopMock,
  waitFor,
  type Store,
} from "../helpers/agecheck"
import { APP, freePort, medusaCli, startMedusa } from "../helpers/medusa-cli"

jest.setTimeout(400 * 1000)

const DB = `medusa-agecheck-modeoff-${process.env.JEST_WORKER_ID || "1"}`
const DATABASE_URL = `postgres://${process.env.DB_USERNAME}:${process.env.DB_PASSWORD}@${process.env.DB_HOST}:${process.env.DB_PORT}/${DB}`
const admin = () => ({ headers: adminHeaders(), validateStatus: () => true })
const agecheckKeys = (m: Record<string, unknown>) => Object.keys(m).filter((k) => k.startsWith("agecheck_"))
const quote = (name: string) => `"${name.replace(/"/g, '""')}"`

async function sql<T = any>(database: string, query: string, params: unknown[] = []): Promise<T[]> {
  const client = new Client({ host: process.env.DB_HOST, port: Number(process.env.DB_PORT), user: process.env.DB_USERNAME, password: process.env.DB_PASSWORD, database })
  await client.connect()
  try {
    return (await client.query(query, params)).rows as T[]
  } finally {
    await client.end()
  }
}

type Mark = { v: number; mode: string; boot_id: string; at: string; source: string; cart_id?: string; order_id?: string }

async function marks(): Promise<Record<string, Mark>> {
  const rows = await sql<{ key: string; value: string }>(DB, `select key, value from navexa_agecheck_setting where key like 'placed_while_off:%' and deleted_at is null`)
  return Object.fromEntries(rows.map((r) => [r.key, JSON.parse(r.value)]))
}

async function setting(key: string): Promise<string | undefined> {
  const [row] = await sql<{ value: string }>(DB, `select value from navexa_agecheck_setting where key = $1 and deleted_at is null`, [key])
  return row?.value
}

// What boot 1 leaves for boot 2.
let store: Store
let execCartId: string
let execOrderId: string
let httpCartId: string
let httpOrderId: string
let draftOrderId: string
let bootStartedAt: number

beforeAll(async () => {
  await startMock()
  bootStartedAt = Date.now()
  await sql("postgres", `DROP DATABASE IF EXISTS ${quote(DB)}`)
  await sql("postgres", `CREATE DATABASE ${quote(DB)}`)
  const dir = mkdtempSync(path.join(os.tmpdir(), "agecheck-modeoff-"))
  const env = {
    DATABASE_URL,
    AGECHECK_FIXTURE_MODE: "off",
    AGECHECK_BOOT_OUT: path.join(dir, "boot.json"),
  }
  try {
    await medusaCli(["db:migrate"], env)
    await medusaCli(["exec", path.join(__dirname, "../helpers/mode-off-boot.ts")], env)
    ;({ store, execCartId, execOrderId } = JSON.parse(readFileSync(env.AGECHECK_BOOT_OUT, "utf8")))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }

  const server = await startMedusa(await freePort(), env)
  try {
    const api = axios.create({ baseURL: server.url, validateStatus: () => true })
    // A storefront checkout with no age step at all: mode "off" admits it.
    const { cartId, headers } = await readyCart(api, store)
    const done = await complete(api, cartId, headers)
    expect(done.status).toBe(200)
    httpCartId = cartId
    httpOrderId = done.data.order.id
    // A staff order: a draft converted on the dashboard's route.
    const created = await api.post(
      "/admin/draft-orders",
      { region_id: store.regionId, sales_channel_id: store.salesChannelId, email: "ada@example.com", items: [{ variant_id: store.variantId, quantity: 1 }], shipping_address: ADDRESS, billing_address: ADDRESS },
      admin()
    )
    expect(created.status).toBe(200)
    draftOrderId = created.data.draft_order.id
    expect((await api.post(`/admin/draft-orders/${draftOrderId}/convert-to-order`, {}, admin())).status).toBe(200)
    // The route's mark is written once it has answered.
    await waitFor(marks, (m) => !!m[`placed_while_off:order:${draftOrderId}`])
    // The off server's order.placed runs leave both orders as they were (mode off processes nothing).
    await new Promise((r) => setTimeout(r, 1000))
  } catch (err) {
    throw new Error(`${(err as Error).message}\n--- medusa start output ---\n${server.output()}`)
  } finally {
    await server.stop()
  }
})

afterAll(async () => {
  delete process.env.AGECHECK_FIXTURE_MODE
  await stopMock()
})

medusaIntegrationTestRunner({
  cwd: APP,
  // The runner keeps an existing database: boot 2 starts on boot 1's store (no pending migrations).
  dbName: DB,
  testSuite: ({ api, getContainer }) => {
    beforeEach(async () => {
      await mockPost("/__mock/reset")
    })

    it("boot 1 marked each order it placed with mode off, the placing process's boot id and the time", async () => {
      const m = await marks()
      expect(Object.keys(m).sort()).toEqual(
        [`placed_while_off:cart:${execCartId}`, `placed_while_off:cart:${httpCartId}`, `placed_while_off:order:${draftOrderId}`].sort()
      )
      const exec = m[`placed_while_off:cart:${execCartId}`]
      const http = m[`placed_while_off:cart:${httpCartId}`]
      const draft = m[`placed_while_off:order:${draftOrderId}`]
      expect(exec).toMatchObject({ v: 1, mode: "off", source: "checkout", cart_id: execCartId })
      expect(http).toMatchObject({ v: 1, mode: "off", source: "checkout", cart_id: httpCartId })
      expect(draft).toMatchObject({ v: 1, mode: "off", source: "draft_order", order_id: draftOrderId })
      // The exec script and the server are two processes; the checkout and the conversion ran in the same server.
      expect(exec.boot_id).not.toBe(http.boot_id)
      expect(http.boot_id).toBe(draft.boot_id)
      for (const mark of [exec, http, draft]) {
        expect(new Date(mark.at).getTime()).toBeGreaterThanOrEqual(bootStartedAt)
        expect(new Date(mark.at).getTime()).toBeLessThanOrEqual(Date.now())
      }
      // Mode off wrote nothing on the orders themselves.
      for (const id of [execOrderId, httpOrderId, draftOrderId]) expect(agecheckKeys(await orderMetadata(getContainer(), id))).toEqual([])
    })

    it("the orders placed while off are not held once the mode is back on: they ship, and the release run leaves them alone", async () => {
      const container = getContainer()
      for (const id of [execOrderId, httpOrderId, draftOrderId]) {
        const view = await api.get(`/admin/orders/${id}/agecheck`, admin())
        expect(view.status).toBe(200)
        expect(view.data).toMatchObject({ agecheck: null, placed_while_off: true, unverified_staff_order: false })
        expect(await attachAndRelease(container, id, "sweep")).toBe("skipped")
        expect(agecheckKeys(await orderMetadata(container, id))).toEqual([])
        const items = await orderItems(container, id)
        const ful = await api.post(`/admin/orders/${id}/fulfillments`, { items, location_id: store.stockLocationId }, admin())
        expect(ful.status).toBe(200)
      }
    })

    it("an order an on process placed without a mark stays held, raises one untracked_order alert, and asks for Retry clearance", async () => {
      const container = getContainer()
      const alerts: any[] = []
      container.resolve(Modules.EVENT_BUS).subscribe("agecheck.alert", async (e: any) => void alerts.push(e?.data ?? e))
      // Created around every workflow (no order.placed run, no validate hook), as an import or a lost run leaves it.
      const [order] = await container.resolve(Modules.ORDER).createOrders([
        {
          currency_code: "usd",
          region_id: store.regionId,
          sales_channel_id: store.salesChannelId,
          email: "ada@example.com",
          shipping_address: ADDRESS,
          billing_address: ADDRESS,
          items: [{ title: "Pod", quantity: 1, unit_price: 25, variant_id: store.variantId }],
        } as any,
      ])
      const items = await orderItems(container, order.id)
      const blocked = await api.post(`/admin/orders/${order.id}/fulfillments`, { items, location_id: store.stockLocationId }, admin())
      expect(blocked.status).toBe(409)
      expect(blocked.data).toMatchObject({ code: "agecheck_held", status: "held" })
      const view = await api.get(`/admin/orders/${order.id}/agecheck`, admin())
      expect(view.data).toMatchObject({ placed_while_off: false, agecheck: { guarded: true, status: "held", untracked: true, retry: { allowed: true } } })

      // The sweep, run as if its grace period had passed for every order, alerts it once; the orders
      // placed while off carry their marks and are not alerted.
      const deps = agecheckDeps(container)
      const pg = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
      const later = new Date(Date.now() + 20 * 60e3)
      const first = await sweepHeldOrders(container, deps, pg, later)
      expect(first).toMatchObject({ error: 0, untracked_scanned: 4, untracked_alerted: 1 })
      const second = await sweepHeldOrders(container, deps, pg, later)
      expect(second).toMatchObject({ error: 0, untracked_scanned: 0, untracked_alerted: 0 })
      const untracked = await waitFor(
        async () => alerts.filter((a) => a.reason === "untracked_order"),
        (list) => list.length >= 1
      )
      await new Promise((r) => setTimeout(r, 300))
      expect(alerts.filter((a) => a.reason === "untracked_order")).toEqual([untracked[0]])
      expect(untracked[0]).toMatchObject({ order_id: order.id, level: "error", extra: { staff_order: true } })

      // Retry clearance starts the check: the order is on the AgeCheck track from then on.
      const retry = await api.post(`/admin/orders/${order.id}/agecheck/retry`, {}, admin())
      expect(retry.status).toBe(200)
      expect(retry.data.agecheck).toMatchObject({ untracked: false, bound_by: "order", verification_id: expect.stringMatching(/^acv_/) })
      expect(alerts.map((a) => a.reason)).not.toContain("validate_not_wired")
    })

    it("the untracked-order query skips exempt channels, tracked orders and every order up to its cursor, in the order orders last changed, in Postgres", async () => {
      const container = getContainer()
      const orderModule = container.resolve(Modules.ORDER)
      const create = async (salesChannelId: string, metadata: Record<string, unknown> = {}) =>
        (await orderModule.createOrders([{ currency_code: "usd", region_id: store.regionId, sales_channel_id: salesChannelId, email: "ada@example.com", metadata } as any]))[0].id as string
      const storefront = await create(store.salesChannelId)
      const wholesale = await create(store.wholesaleChannelId)
      await create(store.salesChannelId, { agecheck_status: "held" })
      const pg = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
      const [installed] = await sql<{ value: string }>(DB, `select value from navexa_agecheck_setting where key = 'installed_at'`)
      const until = new Date(Date.now() + 60e3).toISOString()
      const ids = async (afterAt: string, afterId: string, channels: string[]) =>
        (await pg.raw(UNTRACKED_ORDERS_SQL, [installed.value, until, afterAt, afterId, JSON.stringify(channels), 100])).rows as Array<{ id: string; created_at: string; updated_at: string }>
      const all = await ids(installed.value, "", [])
      // Boot 1's three orders, then the two untracked ones created here; never the tracked one.
      expect(all.map((r) => r.id).sort()).toEqual([execOrderId, httpOrderId, draftOrderId, storefront, wholesale].sort())
      expect(all.slice(3).map((r) => r.id)).toEqual([storefront, wholesale])
      expect((await ids(installed.value, "", [store.wholesaleChannelId])).map((r) => r.id)).not.toContain(wholesale)
      // The cursor is the text Postgres returned: resuming after a row never returns it again.
      const third = all[2]
      expect((await ids(third.updated_at, third.id, [])).map((r) => r.id)).toEqual(all.slice(3).map((r) => r.id))
      // An order that changes after the cursor passed it comes round again (its created_at stays).
      const first = all[0]
      await orderModule.updateOrders([{ id: first.id, metadata: { note: "staff edit" } } as any])
      const again = await ids(all[4].updated_at, all[4].id, [])
      expect(again.map((r) => r.id)).toEqual([first.id])
      expect(again[0].created_at).toBe(first.created_at)
    })

    it("a mark an off process left on a cart never reaches an order an on process places", async () => {
      const container = getContainer()
      const { cartId, headers } = await readyCart(api, store)
      // As a completion an off process began, and that failed after the check, leaves it.
      const at = new Date().toISOString()
      await sql(DB, `insert into navexa_agecheck_setting (id, key, value) values ($1, $2, $3)`, [
        "acst_stale_mark",
        `placed_while_off:cart:${cartId}`,
        JSON.stringify({ v: 1, mode: "off", boot_id: "an-off-process", at, source: "checkout", cart_id: cartId }),
      ])
      const refused = await complete(api, cartId, headers)
      expect(refused.status).toBe(400)
      expect(refused.data.message).toMatch(/not been age-verified/)
      // The refusing process recorded that it saw the cart: no off mark on it exempts an order from now on.
      expect(JSON.parse((await setting(`on_seen:cart:${cartId}`))!)).toMatchObject({ v: 1, mode: "pre-payment", boot_id: expect.any(String) })
      expect((await marks())[`placed_while_off:cart:${cartId}`]).toMatchObject({ boot_id: "an-off-process" })

      // The shopper passes and completes: the order is on the AgeCheck track, and boot 2 wrote no mark.
      const start = await startCheck(api, cartId, headers)
      await decideOnHostedPage(start.hosted_url, "pass")
      expect(await refreshCheck(api, cartId, headers)).toMatchObject({ status: "passed" })
      const done = await complete(api, cartId, headers)
      expect(done.status).toBe(200)
      const orderId = done.data.order.id
      expect(["held", "cleared"]).toContain((await orderMetadata(container, orderId)).agecheck_status)
      expect((await marks())[`placed_while_off:cart:${cartId}`]).toMatchObject({ boot_id: "an-off-process" })
      expect((await api.get(`/admin/orders/${orderId}/agecheck`, admin())).data).toMatchObject({ placed_while_off: false, agecheck: { guarded: true } })
    })

    it("on_seen rows in Postgres: one row per cart (two processes at once leave one), a repeat moves its time; the sweep deletes rows last written more than 30 days ago, each cart's mark first, and no other row", async () => {
      const container = getContainer()
      const deps = agecheckDeps(container)
      const seen = (at: string) => ({ v: 1 as const, mode: "pre-payment" as const, boot_id: "a-process", at })
      // Both read "no row" and insert; the unique index refuses one insert, which is no error.
      await Promise.all([deps.offMarks!.markCartSeenOn("cart_race", seen("2026-11-26T00:00:00.000Z")), deps.offMarks!.markCartSeenOn("cart_race", seen("2026-11-26T00:00:01.000Z"))])
      expect(await sql(DB, `select key from navexa_agecheck_setting where key = 'on_seen:cart:cart_race' and deleted_at is null`)).toHaveLength(1)
      const old = `now() - interval '31 days'`
      const mark = (cartId: string) => JSON.stringify({ v: 1, mode: "off", boot_id: "an-off-process", at: new Date().toISOString(), source: "checkout", cart_id: cartId })
      await sql(
        DB,
        `insert into navexa_agecheck_setting (id, key, value, created_at, updated_at) values
          ('acst_old_seen', 'on_seen:cart:cart_old', '{}', ${old}, ${old}),
          ('acst_not_seen', 'onXseen:cart:cart_old', '{}', ${old}, ${old}),
          ('acst_seen_again', 'on_seen:cart:cart_again', '{}', ${old}, ${old}),
          ('acst_old_mark', 'placed_while_off:cart:cart_old', $1, ${old}, ${old}),
          ('acst_again_mark', 'placed_while_off:cart:cart_again', $2, ${old}, ${old}),
          ('acst_unseen_mark', 'placed_while_off:cart:cart_unseen', $3, ${old}, ${old})`,
        [mark("cart_old"), mark("cart_again"), mark("cart_unseen")]
      )
      // A process with checks on checks cart_again again: the row is rewritten, so its 30 days start over.
      await deps.offMarks!.markCartSeenOn("cart_again", seen(new Date().toISOString()))
      const [again] = await sql<{ fresh: boolean; created: boolean }>(
        DB,
        `select updated_at > now() - interval '1 minute' as fresh, created_at < now() - interval '30 days' as created from navexa_agecheck_setting where key = 'on_seen:cart:cart_again'`
      )
      expect(again).toEqual({ fresh: true, created: true })
      const counts = await sweepHeldOrders(container, deps, container.resolve(ContainerRegistrationKeys.PG_CONNECTION), new Date(Date.now() + 20 * 60e3))
      expect(counts).toMatchObject({ error: 0, on_seen_deleted: 1 })
      expect(await setting("on_seen:cart:cart_old")).toBeUndefined()
      expect(await setting("placed_while_off:cart:cart_old")).toBeUndefined()
      expect(await setting("onXseen:cart:cart_old")).toBe("{}")
      expect(await setting("on_seen:cart:cart_race")).toEqual(expect.any(String))
      expect(JSON.parse((await setting("on_seen:cart:cart_again"))!)).toMatchObject({ boot_id: "a-process" })
      expect(await setting("placed_while_off:cart:cart_again")).toEqual(expect.any(String))
      expect(await setting("placed_while_off:cart:cart_unseen")).toEqual(expect.any(String))
    })

    it("the sweep's delete checks the age again in Postgres: an on_seen row a process with checks on rewrites after the sweep read it stays (its cart's mark goes)", async () => {
      const container = getContainer()
      const service = container.resolve("navexa_agecheck")
      const deps = agecheckDeps(container)
      const old = `now() - interval '31 days'`
      const mark = JSON.stringify({ v: 1, mode: "off", boot_id: "an-off-process", at: new Date().toISOString(), source: "checkout", cart_id: "cart_racing" })
      await sql(
        DB,
        `insert into navexa_agecheck_setting (id, key, value, created_at, updated_at) values
          ('acst_racing_seen', 'on_seen:cart:cart_racing', '{}', ${old}, ${old}),
          ('acst_racing_mark', 'placed_while_off:cart:cart_racing', $1, ${old}, ${old})`,
        [mark]
      )
      const deleteSettings = service.deleteSettings.bind(service)
      const spy = jest.spyOn(service, "deleteSettings").mockImplementation(async (selector: any) => {
        // Between the sweep's read and its delete of the on_seen rows, a checkout sees the cart.
        if (selector?.updated_at) await deps.offMarks!.markCartSeenOn("cart_racing", { v: 1, mode: "pre-payment", boot_id: "a-process", at: new Date().toISOString() })
        return deleteSettings(selector)
      })
      try {
        const deleted = await deps.offMarks!.deleteSeenOlderThan(new Date(Date.now() - 30 * 86400e3))
        expect(deleted).toBe(0)
      } finally {
        spy.mockRestore()
      }
      expect(JSON.parse((await setting("on_seen:cart:cart_racing"))!)).toMatchObject({ boot_id: "a-process" })
      expect(await setting("placed_while_off:cart:cart_racing")).toBeUndefined()
    })

    it("a draft converted in mode off without a mark, after the sweep's scan passed its creation, is held and alerted once", async () => {
      const container = getContainer()
      const alerts: any[] = []
      container.resolve(Modules.EVENT_BUS).subscribe("agecheck.alert", async (e: any) => void alerts.push(e?.data ?? e))
      const untrackedAlerts = (orderId: string) => alerts.filter((a) => a.reason === "untracked_order" && a.order_id === orderId)
      const deps = agecheckDeps(container)
      const pg = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
      const sweep = () => sweepHeldOrders(container, deps, pg, new Date(Date.now() + 20 * 60e3))

      // A staff draft, then a later order the scan passes (untracked: alerted itself).
      const created = await api.post(
        "/admin/draft-orders",
        { region_id: store.regionId, sales_channel_id: store.salesChannelId, email: "ada@example.com", items: [{ variant_id: store.variantId, quantity: 1 }], shipping_address: ADDRESS, billing_address: ADDRESS },
        admin()
      )
      expect(created.status).toBe(200)
      const draftId = created.data.draft_order.id as string
      const [later] = await container.resolve(Modules.ORDER).createOrders([
        { currency_code: "usd", region_id: store.regionId, sales_channel_id: store.salesChannelId, email: "ada@example.com", shipping_address: ADDRESS, billing_address: ADDRESS } as any,
      ])
      expect(await sweep()).toMatchObject({ error: 0 })
      await waitFor(async () => untrackedAlerts(later.id), (list) => list.length === 1)
      expect(untrackedAlerts(draftId)).toEqual([])
      const [draft] = await sql<{ created_at: string }>(DB, `select created_at::text as created_at from "order" where id = $1`, [draftId])
      const cursor = JSON.parse((await setting("untracked_scan_cursor"))!)
      expect(new Date(cursor.updated_at).getTime()).toBeGreaterThan(new Date(draft.created_at).getTime())

      // Host code converts it in a process with mode off: no route, so no mark.
      await medusaCli(["exec", path.join(__dirname, "../helpers/mode-off-convert.ts")], { DATABASE_URL, AGECHECK_FIXTURE_MODE: "off", AGECHECK_DRAFT_ORDER_ID: draftId })
      const [converted] = await sql<{ is_draft_order: boolean; status: string; created_at: string }>(DB, `select is_draft_order, status, created_at::text as created_at from "order" where id = $1`, [draftId])
      expect(converted).toEqual({ is_draft_order: false, status: "pending", created_at: draft.created_at })
      expect((await marks())[`placed_while_off:order:${draftId}`]).toBeUndefined()
      expect(agecheckKeys(await orderMetadata(container, draftId))).toEqual([])

      // Back in this process (mode pre-payment): the order is held, and the sweep alerts it once.
      expect(await sweep()).toMatchObject({ error: 0 })
      await waitFor(async () => untrackedAlerts(draftId), (list) => list.length >= 1)
      expect(await sweep()).toMatchObject({ error: 0, untracked_alerted: 0 })
      await new Promise((r) => setTimeout(r, 300))
      expect(untrackedAlerts(draftId)).toHaveLength(1)
      expect(untrackedAlerts(draftId)[0]).toMatchObject({ level: "error", extra: { created_at: draft.created_at, staff_order: true } })
      expect(untrackedAlerts(later.id)).toHaveLength(1)
      expect(await setting(`untracked_alerted:${draftId}`)).toEqual(expect.any(String))
      const view = await api.get(`/admin/orders/${draftId}/agecheck`, admin())
      expect(view.data).toMatchObject({ placed_while_off: false, agecheck: { guarded: true, status: "held", untracked: true } })
      const items = await orderItems(container, draftId)
      expect((await api.post(`/admin/orders/${draftId}/fulfillments`, { items, location_id: store.stockLocationId }, admin())).status).toBe(409)
    })

    it("an order an off worker placed from a cart this process refused stays held once the sweep deletes the cart's on_seen row, 30 days on", async () => {
      const container = getContainer()
      const deps = agecheckDeps(container)
      const pg = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
      const { cartId, headers } = await readyCart(api, store)
      const refused = await complete(api, cartId, headers)
      expect(refused.status).toBe(400)
      expect(await setting(`on_seen:cart:${cartId}`)).toEqual(expect.any(String))
      // An off worker completes the cart from the payment webhook: its validate hook marks the cart,
      // then the completion creates the order (no order.placed run stamps it in mode off).
      await sql(DB, `insert into navexa_agecheck_setting (id, key, value) values ($1, $2, $3)`, [
        "acst_webhook_mark",
        `placed_while_off:cart:${cartId}`,
        JSON.stringify({ v: 1, mode: "off", boot_id: "an-off-worker", at: new Date().toISOString(), source: "checkout", cart_id: cartId }),
      ])
      await new Promise((r) => setTimeout(r, 20))
      const [order] = await container.resolve(Modules.ORDER).createOrders([
        {
          currency_code: "usd",
          region_id: store.regionId,
          sales_channel_id: store.salesChannelId,
          email: "ada@example.com",
          shipping_address: ADDRESS,
          billing_address: ADDRESS,
          items: [{ title: "Pod", quantity: 1, unit_price: 25, variant_id: store.variantId }],
        } as any,
      ])
      await container.resolve(ContainerRegistrationKeys.LINK).create({ [Modules.ORDER]: { order_id: order.id }, [Modules.CART]: { cart_id: cartId } })
      // Only the on_seen row voids the mark: without it the mark would exempt this order.
      const stored = await deps.offMarks!.find(order.id, cartId)
      const subject = { id: order.id, cart_id: cartId, created_at: order.created_at }
      expect(validOffMark(stored, subject)).toBe(false)
      expect(validOffMark({ ...stored, cartSeenOn: undefined }, subject)).toBe(true)
      expect((await api.get(`/admin/orders/${order.id}/agecheck`, admin())).data).toMatchObject({ placed_while_off: false, agecheck: { guarded: true, status: "held", untracked: true } })

      // 31 days on: the sweep deletes the row, and the cart's mark first.
      const old = `now() - interval '31 days'`
      await sql(DB, `update navexa_agecheck_setting set created_at = ${old}, updated_at = ${old} where key = $1`, [`on_seen:cart:${cartId}`])
      const counts = await sweepHeldOrders(container, deps, pg, new Date(Date.now() + 20 * 60e3))
      expect(counts.error).toBe(0)
      expect(counts.on_seen_deleted).toBeGreaterThanOrEqual(1)
      expect(await setting(`on_seen:cart:${cartId}`)).toBeUndefined()
      expect(await setting(`placed_while_off:cart:${cartId}`)).toBeUndefined()

      // Still held: not exempt, not cleared, refused by the fulfilment block, untracked in the panel.
      expect(await orderHoldState(container, deps, order.id)).toEqual({ cleared: false, status: "held", reason: null, guarded: true })
      expect((await api.get(`/admin/orders/${order.id}/agecheck`, admin())).data).toMatchObject({ placed_while_off: false, agecheck: { guarded: true, status: "held", untracked: true } })
      const items = await orderItems(container, order.id)
      const blocked = await api.post(`/admin/orders/${order.id}/fulfillments`, { items, location_id: store.stockLocationId }, admin())
      expect(blocked.status).toBe(409)
      expect(blocked.data).toMatchObject({ code: "agecheck_held", status: "held" })
    })
  },
})
