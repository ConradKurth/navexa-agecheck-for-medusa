// The shipment backfill's SQL against the real Medusa schema in Postgres (the unit specs only see a
// fake pg). Orders AgeCheck never tracked (exempt channels, pickup, staff-exempt, every order shipped
// before the install) must never take a slot in the batch: reportOrderShipment skips them without a
// stamp, so they would come back every day, and a store shipping more than REPORT_BATCH of them in
// the lookback would never report a guarded order again.
process.env.AGECHECK_FIXTURE_MODE = "pre-payment"

import path from "path"
import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { REPORT_BATCH, REPORT_LOOKBACK_DAYS, SHIPPED_ORDERS_SQL } from "../../src/lib/jobs"
import { seedStore, startMock, stopMock, type Store } from "../helpers/agecheck"

jest.setTimeout(180 * 1000)

beforeAll(startMock)
afterAll(stopMock)

const DAY = 86400e3

medusaIntegrationTestRunner({
  cwd: path.join(__dirname, "../app"),
  testSuite: ({ getContainer }) => {
    let store: Store

    beforeAll(async () => {
      store = await seedStore(getContainer())
    })

    /** An order with one live fulfilment shipped at `shippedAt` (module services: no workflow, no guard). */
    async function shippedOrder(metadata: Record<string, unknown> | null, shippedAt: Date): Promise<string> {
      const container = getContainer()
      const [order] = await container.resolve(Modules.ORDER).createOrders([
        { currency_code: "usd", region_id: store.regionId, sales_channel_id: store.salesChannelId, email: "ada@example.com", metadata } as any,
      ])
      const fulfillment = await container.resolve(Modules.FULFILLMENT).createFulfillment({
        location_id: store.stockLocationId,
        provider_id: "manual_manual",
        delivery_address: { address_1: "12 Main St", city: "Springfield", province: "us-ca", postal_code: "90210", country_code: "us" },
        items: [],
        labels: [],
        order: {},
        shipped_at: shippedAt,
      } as any)
      await container
        .resolve(ContainerRegistrationKeys.LINK)
        .create({ [Modules.ORDER]: { order_id: order.id }, [Modules.FULFILLMENT]: { fulfillment_id: fulfillment.id } })
      return order.id
    }

    it("selects only orders AgeCheck tracks, even behind more than a batch of untracked shipments", async () => {
      const now = Date.now()
      // Untracked orders shipped first, so without the tracked-order filter they fill the batch
      // (ORDER BY shipped_at ASC LIMIT REPORT_BATCH).
      for (let i = 0; i < REPORT_BATCH + 10; i++) {
        await shippedOrder(i % 3 === 0 ? null : i % 3 === 1 ? {} : { agecheck_status: "", note: "x" }, new Date(now - 3 * DAY + i * 1000))
      }
      const at = new Date(now - 2 * DAY).toISOString()
      const cleared = await shippedOrder(
        { agecheck_status: "cleared", agecheck_verification_id: "acv_sql1", agecheck_cleared_at: at },
        new Date(now - 2 * DAY + 1000)
      )
      // Tracked by its verification id alone (a held order shipped around the guard).
      const bound = await shippedOrder({ agecheck_verification_id: "acv_sql2" }, new Date(now - 2 * DAY + 2000))
      // Already acknowledged, and shipped before the lookback: neither is selected.
      await shippedOrder(
        { agecheck_status: "cleared", agecheck_verification_id: "acv_sql3", agecheck_cleared_at: at, agecheck_shipment_reported_at: at },
        new Date(now - 2 * DAY + 3000)
      )
      await shippedOrder(
        { agecheck_status: "cleared", agecheck_verification_id: "acv_sql4", agecheck_cleared_at: at },
        new Date(now - (REPORT_LOOKBACK_DAYS + 1) * DAY)
      )

      const pg = getContainer().resolve(ContainerRegistrationKeys.PG_CONNECTION)
      const cutoff = new Date(now - REPORT_LOOKBACK_DAYS * DAY).toISOString()
      const { rows } = await pg.raw(SHIPPED_ORDERS_SQL, [cutoff, REPORT_BATCH])
      expect(rows.map((r: { id: string }) => r.id)).toEqual([cleared, bound])
    })
  },
})
