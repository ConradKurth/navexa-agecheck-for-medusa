// ReportShipment for a guarded order, once (the ack is stamped on the order, so a later fulfilment's
// event spends none of the key's rate budget), and the shipped-uncleared detector for fulfilments that
// went around the plugin's route guard (an in-process workflow call).
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { AgeCheckError } from "./client"
import { agecheckDeps, type AgeCheckDeps } from "./deps"
import { emitAlert } from "./events"
import { ORDER_FIELDS, orderSubject, type AgeCheckOrder } from "./load"
import { orderLockKey, withLock } from "./lock"
import { isAgeCheckCleared, writeOrderMetadata } from "./order-metadata"
import { evaluateRequirement } from "./requirement"
import { KEYS } from "./types"

type Container = { resolve: (key: string) => any }

type ShippedOrder = AgeCheckOrder & { fulfillments?: Array<{ shipped_at?: string | Date | null; canceled_at?: string | Date | null }> | null }

export type ReportOutcome = "skipped" | "already_reported" | "reported"

async function loadShippedOrder(container: Container, orderId: string): Promise<ShippedOrder | null> {
  const { data } = await container.resolve(ContainerRegistrationKeys.QUERY).graph({
    entity: "order",
    fields: [...ORDER_FIELDS, "fulfillments.shipped_at", "fulfillments.canceled_at"],
    filters: { id: orderId },
  })
  return (data?.[0] as ShippedOrder | undefined) ?? null
}

/** The first live fulfilment's shipped_at; now when none carries one. */
function shippedAtOf(order: ShippedOrder, fallback: Date): Date {
  const times = (order.fulfillments ?? [])
    .filter((f) => !f.canceled_at && f.shipped_at)
    .map((f) => new Date(f.shipped_at as string).getTime())
    .filter((t) => !Number.isNaN(t))
  return times.length ? new Date(Math.min(...times)) : fallback
}

export async function reportOrderShipment(
  container: Container,
  orderId: string,
  trigger: string,
  opts: { deps?: AgeCheckDeps; now?: Date; shippedAt?: Date } = {}
): Promise<ReportOutcome> {
  const deps = opts.deps ?? agecheckDeps(container)
  const now = opts.now ?? new Date()
  const order = await loadShippedOrder(container, orderId)
  if (!order) return "skipped"
  const requirement = evaluateRequirement(await orderSubject(container, order), deps.options, await deps.installedAt())
  if (!requirement.guarded) return "skipped"
  const m = order.metadata ?? {}
  if (m[KEYS.shipmentReportedAt]) return "already_reported"
  const uncleared = !isAgeCheckCleared(m)
  if (uncleared && !m[KEYS.shippedUnclearedAt]) {
    await withLock(container, orderLockKey(order.id), 15, () => writeOrderMetadata(container, order, { [KEYS.shippedUnclearedAt]: now.toISOString() }))
    await emitAlert(container, {
      reason: "shipped_uncleared",
      level: "error",
      order_id: order.id,
      message: `the order shipped while AgeCheck held it (agecheck_status ${String(m[KEYS.status] ?? "absent")}); AgeCheck flags it to its operators`,
      extra: { trigger },
    })
  }
  const client = deps.client("fulfillment")
  if (!client) throw new AgeCheckError("unavailable", "agecheck fulfilment key is not configured")
  try {
    await client.reportShipment(order.id, opts.shippedAt ?? shippedAtOf(order, now))
  } catch (err) {
    await emitAlert(container, {
      reason: "report_shipment_failed",
      level: "warning",
      order_id: order.id,
      code: err instanceof AgeCheckError ? err.code : "unknown",
      message: "ReportShipment failed; the daily report-shipments job retries it",
    })
    throw err
  }
  try {
    await withLock(container, orderLockKey(order.id), 15, async () => {
      // Re-read under the lock: the release run may have merged keys meanwhile.
      const fresh = await loadShippedOrder(container, order.id)
      if (fresh) await writeOrderMetadata(container, fresh, { [KEYS.shipmentReportedAt]: new Date().toISOString() })
    })
  } catch (err) {
    // AgeCheck has the shipment; without the stamp the backfill only re-reports it, which it ignores.
    container.resolve(ContainerRegistrationKeys.LOGGER).warn(`agecheck: shipment of ${order.id} reported but not recorded: ${(err as Error)?.message}`)
  }
  return "reported"
}
