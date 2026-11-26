// Mode "off" and back on (0.1.1). Boot 1 runs the store with mode "off" in its own processes through
// the Medusa CLI, as a deploy does: `medusa db:migrate`; `medusa exec` (a one-off script: seeds the
// store and places a checkout order through the workflows, no subscribers); then `medusa start`,
// where a shopper checks out over HTTP and staff convert a draft order. Each process in mode off marks
// the orders it places (the validate hook marks the cart, the convert-to-order route the order).
// Boot 2 is this suite's app on the same database with mode "pre-payment": the marked orders are not
// held (they ship, the release run leaves them alone, the panel warns they were never verified);
// an order an on process placed without a mark stays held, raises one untracked_order alert and
// shows the Retry clearance hint; a mark an off process left on a cart is deleted by the first on
// checkout of that cart.
process.env.AGECHECK_FIXTURE_MODE = "pre-payment"

import { mkdtempSync, readFileSync, rmSync } from "fs"
import os from "os"
import path from "path"
import axios from "axios"
import { Client } from "pg"
import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { agecheckDeps, attachAndRelease } from "@navexa/agecheck-medusa"
import { sweepHeldOrders, UNTRACKED_ORDERS_SQL } from "../../src/lib/jobs"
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
    DATABASE_URL: `postgres://${process.env.DB_USERNAME}:${process.env.DB_PASSWORD}@${process.env.DB_HOST}:${process.env.DB_PORT}/${DB}`,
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

    it("the untracked-order query skips exempt channels and every order up to its cursor, in Postgres", async () => {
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
        (await pg.raw(UNTRACKED_ORDERS_SQL, [until, afterAt, afterId, JSON.stringify(channels), 100])).rows as Array<{ id: string; created_at: string }>
      const all = await ids(installed.value, "", [])
      // Boot 1's three orders, then the two untracked ones created here; never the tracked one.
      expect(all.map((r) => r.id).sort()).toEqual([execOrderId, httpOrderId, draftOrderId, storefront, wholesale].sort())
      expect(all.slice(3).map((r) => r.id)).toEqual([storefront, wholesale])
      expect((await ids(installed.value, "", [store.wholesaleChannelId])).map((r) => r.id)).not.toContain(wholesale)
      // The cursor is the text Postgres returned: resuming after a row never returns it again.
      const third = all[2]
      expect((await ids(third.created_at, third.id, [])).map((r) => r.id)).toEqual(all.slice(3).map((r) => r.id))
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
      expect((await marks())[`placed_while_off:cart:${cartId}`]).toBeUndefined()

      // The shopper passes and completes: the order is on the AgeCheck track, and boot 2 wrote no mark.
      const start = await startCheck(api, cartId, headers)
      await decideOnHostedPage(start.hosted_url, "pass")
      expect(await refreshCheck(api, cartId, headers)).toMatchObject({ status: "passed" })
      const done = await complete(api, cartId, headers)
      expect(done.status).toBe(200)
      const orderId = done.data.order.id
      expect(["held", "cleared"]).toContain((await orderMetadata(container, orderId)).agecheck_status)
      expect((await marks())[`placed_while_off:cart:${cartId}`]).toBeUndefined()
      expect((await api.get(`/admin/orders/${orderId}/agecheck`, admin())).data).toMatchObject({ placed_while_off: false, agecheck: { guarded: true } })
    })
  },
})
