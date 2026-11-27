// Mode "off" and back on (0.1.1). Boot 1 runs the store with mode "off" in its own processes through
// the Medusa CLI, as a deploy does: `medusa db:migrate`; `medusa exec` (a one-off script: seeds the
// store and places a checkout order through the workflows, no subscribers); then `medusa start`,
// where a shopper checks out over HTTP and staff convert a draft order. Mode off records nothing.
// Boot 2 is this suite's app on the same database with mode "pre-payment". No order is exempt
// because of the mode it was placed in: every order boot 1 placed is held (409 at fulfilment) and
// shows the panel's Retry clearance hint; the release sweep raises one untracked_order alert per
// order, once; Retry clearance binds an order-bound verification and emails the shopper a link
// (no validate_not_wired alert), and the order ships once the shopper passes. A draft converted
// in mode off by host code after the sweep's scan passed its creation is alerted once too. An order
// fulfilled and shipped in full while off (the normal use of off) is left alone: no alert, Retry
// clearance refused (no link to its shopper), and the shipment backfill neither flags nor reports
// it; a partly shipped one is held and alerted like the others.
process.env.AGECHECK_FIXTURE_MODE = "pre-payment"

import { mkdtempSync, readFileSync, rmSync } from "fs"
import os from "os"
import path from "path"
import axios from "axios"
import { Client } from "pg"
import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { agecheckDeps, orderHoldState } from "@navexa/agecheck-medusa"
import { reportShippedOrders, sweepHeldOrders, UNTRACKED_ORDERS_SQL } from "../../src/lib/jobs"
import {
  ADDRESS,
  adminHeaders,
  complete,
  mockGet,
  mockPost,
  orderItems,
  orderMetadata,
  readyCart,
  signedWebhook,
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
const agecheckKeys = (m: Record<string, unknown> | null | undefined) => Object.keys(m ?? {}).filter((k) => k.startsWith("agecheck_"))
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
/** A draft of two units converted while off, one of them fulfilled and shipped then. */
let partialOrderId: string
/** A checkout order fulfilled and shipped in full while off. */
let shippedCartId: string
let shippedOrderId: string
/** Boot 1's orders that are held once checks are back on. */
const offOrders = () => [execOrderId, httpOrderId, draftOrderId, partialOrderId]
/** Every order boot 1 placed. */
const bootOrders = () => [...offOrders(), shippedOrderId]

/** Fulfils `quantity` of each item (all of it by default) and ships that fulfilment, over HTTP. */
async function fulfilAndShip(api: any, orderId: string, quantity?: number) {
  const before = await api.get(`/admin/orders/${orderId}?fields=id,*items`, admin())
  expect(before.status).toBe(200)
  const items = before.data.order.items.map((i: any) => ({ id: i.id, quantity: quantity ?? Number(i.quantity) }))
  const ful = await api.post(`/admin/orders/${orderId}/fulfillments`, { items, location_id: store.stockLocationId }, admin())
  expect(ful.status).toBe(200)
  const after = await api.get(`/admin/orders/${orderId}?fields=id,*fulfillments`, admin())
  const [fulfilment] = after.data.order.fulfillments
  const ship = await api.post(`/admin/orders/${orderId}/fulfillments/${fulfilment.id}/shipments`, { items }, admin())
  expect(ship.status).toBe(200)
}

beforeAll(async () => {
  await startMock()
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
    // Shipping while off is what off is for: a checkout order fulfilled and shipped in full, and a
    // staff order of two units with one fulfilled and shipped.
    const shipped = await readyCart(api, store)
    const shippedDone = await complete(api, shipped.cartId, shipped.headers)
    expect(shippedDone.status).toBe(200)
    shippedCartId = shipped.cartId
    shippedOrderId = shippedDone.data.order.id
    await fulfilAndShip(api, shippedOrderId)
    const partial = await api.post(
      "/admin/draft-orders",
      { region_id: store.regionId, sales_channel_id: store.salesChannelId, email: "ada@example.com", items: [{ variant_id: store.variantId, quantity: 2 }], shipping_address: ADDRESS, billing_address: ADDRESS },
      admin()
    )
    expect(partial.status).toBe(200)
    partialOrderId = partial.data.draft_order.id
    expect((await api.post(`/admin/draft-orders/${partialOrderId}/convert-to-order`, {}, admin())).status).toBe(200)
    await fulfilAndShip(api, partialOrderId, 1)
    // The off server's order.placed and shipment.created runs leave the orders as they were (mode off processes nothing).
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
    // Each test starts from boot 1's store: the runner drops what an earlier test wrote.
    beforeEach(async () => {
      await mockPost("/__mock/reset")
    })

    it("boot 1 recorded nothing about the mode: no agecheck_* key on its carts or orders, no cart check, no setting but installed_at", async () => {
      for (const id of bootOrders()) expect(agecheckKeys(await orderMetadata(getContainer(), id))).toEqual([])
      const carts = await sql<{ id: string; metadata: Record<string, unknown> | null }>(DB, `select id, metadata from cart where id = any($1)`, [[execCartId, httpCartId, shippedCartId]])
      expect(carts).toHaveLength(3)
      for (const cart of carts) expect(agecheckKeys(cart.metadata)).toEqual([])
      expect(await sql(DB, `select id from navexa_agecheck_cart_check`)).toEqual([])
      const keys = (await sql<{ key: string }>(DB, `select key from navexa_agecheck_setting where deleted_at is null`)).map((r) => r.key)
      expect(keys).toEqual(["installed_at"])
    })

    it("every order placed while off is held once checks are back on: 409 at fulfilment, the Retry clearance hint, never exempt", async () => {
      const container = getContainer()
      for (const id of offOrders()) {
        const view = await api.get(`/admin/orders/${id}/agecheck`, admin())
        expect(view.status).toBe(200)
        // 0.1.0's fields, nothing that would exempt an order.
        expect(Object.keys(view.data).sort()).toEqual(["agecheck", "test_mode", "unverified_staff_order"])
        expect(view.data).toMatchObject({
          unverified_staff_order: false,
          agecheck: { guarded: true, exempt_reason: null, status: "held", untracked: true, verification_id: null, retry: { allowed: true, refusal: null } },
        })
        expect(await orderHoldState(container, agecheckDeps(container), id)).toEqual({ cleared: false, status: "held", reason: null, guarded: true })
        const items = await orderItems(container, id)
        const ful = await api.post(`/admin/orders/${id}/fulfillments`, { items, location_id: store.stockLocationId }, admin())
        expect(ful.status).toBe(409)
        expect(ful.data).toMatchObject({ code: "agecheck_held", status: "held" })
        expect(agecheckKeys(await orderMetadata(container, id))).toEqual([])
      }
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
      // Boot 1's orders (the shipped one too: the sweep reads its items and fulfilments, not the
      // query), then the two untracked ones created here; never the tracked one.
      const boot = bootOrders().length
      expect(all.map((r) => r.id).sort()).toEqual([...bootOrders(), storefront, wholesale].sort())
      expect(all.slice(boot).map((r) => r.id)).toEqual([storefront, wholesale])
      expect((await ids(installed.value, "", [store.wholesaleChannelId])).map((r) => r.id)).not.toContain(wholesale)
      // The cursor is the text Postgres returned: resuming after a row never returns it again.
      const last = all[boot - 1]
      expect((await ids(last.updated_at, last.id, [])).map((r) => r.id)).toEqual(all.slice(boot).map((r) => r.id))
      // An order that changes after the cursor passed it comes round again (its created_at stays).
      const first = all[0]
      await orderModule.updateOrders([{ id: first.id, metadata: { note: "staff edit" } } as any])
      const again = await ids(all[all.length - 1].updated_at, all[all.length - 1].id, [])
      expect(again.map((r) => r.id)).toEqual([first.id])
      expect(again[0].created_at).toBe(first.created_at)
    })

    it("the release sweep raises one untracked_order alert per order placed while off (and per order created around every workflow), once, and changes nothing on them", async () => {
      const container = getContainer()
      // Created around every workflow while checks are on (no validate hook, no order.placed run), as
      // an import or a lost run leaves it.
      const [around] = await container.resolve(Modules.ORDER).createOrders([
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
      const alerts: any[] = []
      container.resolve(Modules.EVENT_BUS).subscribe("agecheck.alert", async (e: any) => void alerts.push(e?.data ?? e))
      const untracked = (orderId: string) => alerts.filter((a) => a.reason === "untracked_order" && a.order_id === orderId)
      const deps = agecheckDeps(container)
      const pg = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
      // As if the grace period had passed for every order.
      const later = new Date(Date.now() + 20 * 60e3)
      const expected = [...offOrders(), around.id]
      const first = await sweepHeldOrders(container, deps, pg, later)
      // The order shipped in full while off is counted, not alerted.
      expect(first).toMatchObject({ error: 0, untracked_alerted: expected.length, untracked_shipped: 1 })
      const second = await sweepHeldOrders(container, deps, pg, later)
      expect(second).toMatchObject({ error: 0, untracked_scanned: 0, untracked_alerted: 0 })
      await waitFor(
        async () => expected.every((id) => untracked(id).length >= 1),
        (all) => all
      )
      await new Promise((r) => setTimeout(r, 300))
      for (const id of expected) {
        expect(untracked(id)).toHaveLength(1)
        expect(untracked(id)[0]).toMatchObject({ level: "error", message: expect.stringMatching(/press Retry clearance/) })
        expect(await setting(`untracked_alerted:${id}`)).toEqual(expect.any(String))
      }
      expect(untracked(execOrderId)[0].extra).toMatchObject({ staff_order: false })
      expect(untracked(httpOrderId)[0].extra).toMatchObject({ staff_order: false })
      expect(untracked(draftOrderId)[0].extra).toMatchObject({ staff_order: true })
      expect(untracked(partialOrderId)[0].extra).toMatchObject({ staff_order: true })
      expect(untracked(around.id)[0].extra).toMatchObject({ staff_order: true })
      expect(untracked(shippedOrderId)).toEqual([])
      expect(await setting(`untracked_alerted:${shippedOrderId}`)).toBeUndefined()
      // The alert is all the sweep did: nothing processes an untracked order on its own, and it stays held.
      for (const id of expected) {
        expect(agecheckKeys(await orderMetadata(container, id))).toEqual([])
        expect(await orderHoldState(container, deps, id)).toMatchObject({ guarded: true, cleared: false, status: "held" })
      }
    })

    it("Retry clearance on an order placed while off binds an order-bound verification and emails the shopper a link (no validate_not_wired); it ships once the shopper passes", async () => {
      const container = getContainer()
      await mockPost("/__mock/config", { links: "on" })
      const alerts: any[] = []
      container.resolve(Modules.EVENT_BUS).subscribe("agecheck.alert", async (e: any) => void alerts.push(e?.data ?? e))
      for (const id of [execOrderId, draftOrderId]) {
        const retry = await api.post(`/admin/orders/${id}/agecheck/retry`, {}, admin())
        expect(retry.status).toBe(200)
        expect(retry.data).toMatchObject({
          outcome: "pending",
          agecheck: { untracked: false, status: "pending", bound_by: "order", verification_id: expect.stringMatching(/^acv_/), link: { state: "sent" } },
        })
        const vid = retry.data.agecheck.verification_id
        const requests = await mockGet("/__mock/requests")
        expect(requests.find((r: any) => r.rpc === "CreateVerification" && r.body?.orderExternalId === id)).toMatchObject({ key: "liveFulfilment" })
        const state = await mockGet("/__mock/verifications")
        expect(state.links.filter((l: any) => l.verificationId === vid)).toHaveLength(1)
        // Still held until AgeCheck answers CLEARED.
        const items = await orderItems(container, id)
        expect((await api.post(`/admin/orders/${id}/fulfillments`, { items, location_id: store.stockLocationId }, admin())).status).toBe(409)

        // The shopper passes on the emailed link's page; AgeCheck delivers the signed webhook.
        await mockPost("/__mock/decide", { id: vid, status: "passed", passClass: "doc_only" })
        const delivery = signedWebhook({ event_id: `acve_${id}`, organization_id: "org_mock000001", verification_id: vid, state: "passed", order_external_id: id })
        expect((await api.post("/webhooks/agecheck", delivery.raw, { headers: delivery.headers, validateStatus: () => true })).status).toBe(200)
        expect(await orderMetadata(container, id)).toMatchObject({ agecheck_status: "cleared" })
        const ful = await api.post(`/admin/orders/${id}/fulfillments`, { items, location_id: store.stockLocationId }, admin())
        expect(ful.status).toBe(200)
      }
      await new Promise((r) => setTimeout(r, 300))
      expect(alerts.map((a) => a.reason)).not.toContain("validate_not_wired")
    })

    it("a draft converted in mode off by host code, after the sweep's scan passed its creation, is held and alerted once", async () => {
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

      // Host code converts it in a process with mode off (no subscribers: no order.placed run).
      await medusaCli(["exec", path.join(__dirname, "../helpers/mode-off-convert.ts")], { DATABASE_URL, AGECHECK_FIXTURE_MODE: "off", AGECHECK_DRAFT_ORDER_ID: draftId })
      const [converted] = await sql<{ is_draft_order: boolean; status: string; created_at: string }>(DB, `select is_draft_order, status, created_at::text as created_at from "order" where id = $1`, [draftId])
      expect(converted).toEqual({ is_draft_order: false, status: "pending", created_at: draft.created_at })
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
      expect(view.data).toMatchObject({ agecheck: { guarded: true, status: "held", untracked: true } })
      expect(view.data.placed_while_off).toBeUndefined()
      const items = await orderItems(container, draftId)
      expect((await api.post(`/admin/orders/${draftId}/fulfillments`, { items, location_id: store.stockLocationId }, admin())).status).toBe(409)
    })

    it("an order fulfilled and shipped in full while off is left alone: no alert, Retry clearance refused (no link), and the shipment backfill neither flags nor reports it", async () => {
      const container = getContainer()
      await mockPost("/__mock/config", { links: "on" })
      const alerts: any[] = []
      container.resolve(Modules.EVENT_BUS).subscribe("agecheck.alert", async (e: any) => void alerts.push(e?.data ?? e))
      const deps = agecheckDeps(container)
      const pg = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)

      // The panel: shipped without verification, nothing asks for Retry clearance.
      const view = await api.get(`/admin/orders/${shippedOrderId}/agecheck`, admin())
      expect(view.status).toBe(200)
      expect(view.data).toMatchObject({
        unverified_staff_order: false,
        agecheck: { guarded: true, exempt_reason: null, untracked: false, shipped_untracked: true, verification_id: null, retry: { allowed: false, refusal: "already_shipped" } },
      })
      // A partly shipped order is held like the others: its hold stops the rest.
      const partial = await api.get(`/admin/orders/${partialOrderId}/agecheck`, admin())
      expect(partial.data).toMatchObject({ agecheck: { status: "held", untracked: true, shipped_untracked: false, retry: { allowed: true, refusal: null } } })
      const rest = (await orderItems(container, partialOrderId)).map((i) => ({ ...i, quantity: 1 }))
      expect((await api.post(`/admin/orders/${partialOrderId}/fulfillments`, { items: rest, location_id: store.stockLocationId }, admin())).status).toBe(409)

      // Following the recovery anyway: refused, and nothing reaches AgeCheck or the shopper.
      const retry = await api.post(`/admin/orders/${shippedOrderId}/agecheck/retry`, {}, admin())
      expect(retry.status).toBe(409)
      expect(retry.data).toMatchObject({ code: "already_shipped", agecheck: { shipped_untracked: true } })

      // The sweep (as if the grace period had passed) and the daily shipment backfill.
      const later = new Date(Date.now() + 20 * 60e3)
      expect(await sweepHeldOrders(container, deps, pg, later)).toMatchObject({ error: 0, untracked_shipped: 1 })
      expect(await reportShippedOrders(container, deps, pg, { now: later, sleep: async () => {} })).toMatchObject({ error: 0, reported: 0 })
      await waitFor(
        async () => alerts.filter((a) => a.reason === "untracked_order" && a.order_id === partialOrderId),
        (list) => list.length === 1
      )
      await new Promise((r) => setTimeout(r, 300))
      expect(alerts.filter((a) => a.order_id === shippedOrderId)).toEqual([])
      expect(alerts.map((a) => a.reason)).not.toContain("shipped_uncleared")
      const requests = await mockGet("/__mock/requests")
      expect(requests.filter((r: any) => JSON.stringify(r.body ?? {}).includes(shippedOrderId))).toEqual([])
      expect((await mockGet("/__mock/verifications")).links).toEqual([])
      expect(agecheckKeys(await orderMetadata(container, shippedOrderId))).toEqual([])
    })
  },
})
