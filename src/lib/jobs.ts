// The release sweep and the shipment backfill (ports of Zavro's jobs). Raw SQL, to select on metadata keys.
import { AgeCheckError } from "./client"
import type { AgeCheckDeps } from "./deps"
import { AGECHECK_REVIEW_REASONS, attachAndRelease, markSweepExpired, type AgeCheckOutcome } from "./release"
import { reportOrderShipment } from "./shipment"
import { KEYS } from "./types"

type Container = { resolve: (key: string) => any }
export type PgLike = { raw: (sql: string, bindings?: unknown[]) => Promise<{ rows: any[] }> }

export const SWEEP_BATCH = 50
export const SWEEP_LOOKBACK_DAYS = 30
export const CART_CHECK_TTL_DAYS = 30

export const HELD_ORDERS_SQL = `SELECT id FROM "order"
  WHERE deleted_at IS NULL AND is_draft_order = false AND status <> 'canceled'
    AND created_at >= ?
    AND metadata->>'${KEYS.status}' IN ('held', 'pending')
    AND coalesce(metadata->>'${KEYS.reason}', '') NOT IN (${AGECHECK_REVIEW_REASONS.map(() => "?").join(", ")})
  ORDER BY updated_at ASC
  LIMIT ?`

export const EXPIRED_ORDERS_SQL = `SELECT id FROM "order"
  WHERE deleted_at IS NULL AND is_draft_order = false AND status <> 'canceled'
    AND created_at < ?
    AND metadata->>'${KEYS.status}' IN ('held', 'pending')
    AND metadata->>'${KEYS.sweepExpiredAt}' IS NULL
  ORDER BY created_at ASC
  LIMIT ?`

/**
 * Backstop for the order.placed subscriber once its retries are spent, for verifications that passed
 * before AttachOrder (no webhook names an order then), and for emailed links a store-wide refusal
 * deferred: re-run every held or pending order not parked for review. Each HOLD answer rewrites the
 * order, so oldest-updated first rotates through a backlog larger than one batch. An order still held
 * past the lookback gets one alert (sweep_expired) instead of dropping out silently. Cart-check rows
 * older than 30 days are deleted.
 */
export async function sweepHeldOrders(container: Container, deps: AgeCheckDeps, pg: PgLike, now: Date = new Date()): Promise<Record<string, number>> {
  const cutoff = new Date(now.getTime() - SWEEP_LOOKBACK_DAYS * 86400e3).toISOString()
  const { rows } = await pg.raw(HELD_ORDERS_SQL, [cutoff, ...AGECHECK_REVIEW_REASONS, SWEEP_BATCH])
  const counts: Record<string, number> = { scanned: rows.length, error: 0 }
  for (const row of rows as Array<{ id: string }>) {
    let outcome: AgeCheckOutcome | "error"
    try {
      outcome = await attachAndRelease(container, row.id, "sweep", { deps })
    } catch {
      outcome = "error"
    }
    counts[outcome] = (counts[outcome] ?? 0) + 1
  }
  const { rows: expired } = await pg.raw(EXPIRED_ORDERS_SQL, [cutoff, SWEEP_BATCH])
  for (const row of expired as Array<{ id: string }>) {
    try {
      if (await markSweepExpired(container, row.id, now, SWEEP_LOOKBACK_DAYS)) counts.expired = (counts.expired ?? 0) + 1
    } catch {
      counts.error += 1
    }
  }
  try {
    counts.cart_checks_deleted = await deps.cartChecks.deleteOlderThan(new Date(now.getTime() - CART_CHECK_TTL_DAYS * 86400e3))
  } catch {
    counts.error += 1
  }
  return counts
}

export const REPORT_LOOKBACK_DAYS = 14
export const REPORT_BATCH = 50
export const REPORT_PACE_MS = 1000

// Only orders AgeCheck tracks (Zavro's filter): an untracked order (exempt channel, pickup,
// staff-exempt, shipped before the install) is skipped without a stamp, so it would come back every
// day and, past REPORT_BATCH of them in the lookback, starve every guarded order of a slot. A guarded
// order carries agecheck_status from its cart stamp or from the first step of its release run.
export const SHIPPED_ORDERS_SQL = `SELECT o.id, min(f.shipped_at) AS shipped_at
  FROM "order" o
  JOIN order_fulfillment ofl ON ofl.order_id = o.id AND ofl.deleted_at IS NULL
  JOIN fulfillment f ON f.id = ofl.fulfillment_id AND f.deleted_at IS NULL AND f.canceled_at IS NULL
  WHERE o.deleted_at IS NULL AND o.is_draft_order = false
    AND f.shipped_at >= ?
    AND (coalesce(o.metadata->>'${KEYS.status}', '') <> '' OR coalesce(o.metadata->>'${KEYS.verificationId}', '') <> '')
    AND coalesce(o.metadata->>'${KEYS.shipmentReportedAt}', '') = ''
  GROUP BY o.id
  ORDER BY min(f.shipped_at) ASC
  LIMIT ?`

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/**
 * Backstop for the shipment.created subscriber, and the only reporter for fulfilment-level shipments
 * (POST /admin/fulfillments/:id/shipment emits no shipment.created): report every order AgeCheck
 * tracks with a live fulfilment shipped in the lookback and no acknowledged report yet. Capped, paced
 * well under the key's refill, and stops at the first RESOURCE_EXHAUSTED so checkout keeps its budget.
 */
export async function reportShippedOrders(
  container: Container,
  deps: AgeCheckDeps,
  pg: PgLike,
  opts: { now?: Date; sleep?: (ms: number) => Promise<void> } = {}
): Promise<Record<string, number>> {
  const now = opts.now ?? new Date()
  const sleep = opts.sleep ?? defaultSleep
  const cutoff = new Date(now.getTime() - REPORT_LOOKBACK_DAYS * 86400e3).toISOString()
  const { rows } = await pg.raw(SHIPPED_ORDERS_SQL, [cutoff, REPORT_BATCH])
  const list = rows as Array<{ id: string; shipped_at: string | Date }>
  const counts: Record<string, number> = { scanned: list.length, reported: 0, skipped: 0, error: 0, deferred: 0 }
  let called = false
  for (const [i, row] of list.entries()) {
    try {
      if (called) await sleep(REPORT_PACE_MS)
      const outcome = await reportOrderShipment(container, row.id, "backfill", { deps, now, shippedAt: new Date(row.shipped_at) })
      if (outcome === "reported") {
        called = true
        counts.reported++
      } else counts.skipped++
    } catch (err) {
      counts.error++
      called = true
      if (err instanceof AgeCheckError && err.code === "resource_exhausted") {
        counts.deferred = list.length - i - 1
        break
      }
    }
  }
  return counts
}
