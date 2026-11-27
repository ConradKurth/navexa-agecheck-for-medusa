// The release sweep and the shipment backfill (ports of Zavro's jobs). Raw SQL, to select on metadata keys.
import { AgeCheckError } from "./client"
import type { AgeCheckDeps } from "./deps"
import { emitAlert } from "./events"
import { loadOrder, orderSubject, shippedInFull } from "./load"
import { AGECHECK_REVIEW_REASONS, attachAndRelease, markSweepExpired, type AgeCheckOutcome } from "./release"
import { evaluateRequirement } from "./requirement"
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
 * past the lookback gets one alert (sweep_expired) instead of dropping out silently. A guarded order
 * with no AgeCheck state gets one alert too (alertUntrackedOrders). Cart-check rows older than 30 days
 * are deleted.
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
    const untracked = await alertUntrackedOrders(container, deps, pg, now)
    counts.untracked_scanned = untracked.scanned
    counts.untracked_alerted = untracked.alerted
    counts.untracked_shipped = untracked.shipped
    counts.error += untracked.error
  } catch {
    counts.error += 1
  }
  try {
    counts.cart_checks_deleted = await deps.cartChecks.deleteOlderThan(new Date(now.getTime() - CART_CHECK_TTL_DAYS * 86400e3))
  } catch {
    counts.error += 1
  }
  return counts
}

export const UNTRACKED_BATCH = 100
/** Pages per sweep (up to 500 orders), so a store with many exempt orders never outruns the scan. */
export const UNTRACKED_PAGES = 5
/** An order changed more recently than this is left to its order.placed run. */
export const UNTRACKED_GRACE_MINUTES = 15
/** Where the untracked-order scan stopped: {updated_at, id} of the last order it looked at. */
export const UNTRACKED_CURSOR_SETTING = "untracked_scan_cursor"

// Orders created since the install with no AgeCheck state outside the exempt sales channels (a JSON
// array), in the order they last changed, after the cursor. An order can become one long after it
// was created (a draft converted to an order keeps the draft's created_at; an import may backdate
// it), and its change moves updated_at past the cursor, so the scan reaches it then. updated_at is
// compared as Postgres returns it in text, so the cursor never loses its microseconds.
export const UNTRACKED_ORDERS_SQL = `SELECT id, created_at::text AS created_at, updated_at::text AS updated_at FROM "order"
  WHERE deleted_at IS NULL AND is_draft_order = false AND status <> 'canceled'
    AND created_at >= ?::timestamptz
    AND updated_at < ?::timestamptz
    AND (updated_at, id) > (?::timestamptz, ?)
    AND coalesce(metadata->>'${KEYS.status}', '') = ''
    AND coalesce(metadata->>'${KEYS.verificationId}', '') = ''
    AND coalesce(sales_channel_id, '') NOT IN (SELECT jsonb_array_elements_text(?::jsonb))
  ORDER BY updated_at ASC, id ASC
  LIMIT ?`

type Cursor = { updated_at: string; id: string }

function parseCursor(raw: string | null): Cursor | null {
  try {
    const c = raw ? JSON.parse(raw) : null
    return c && typeof c.updated_at === "string" && typeof c.id === "string" ? { updated_at: c.updated_at, id: c.id } : null
  } catch {
    return null
  }
}

/**
 * One agecheck.alert (untracked_order) per guarded order that carries no AgeCheck state: placed while
 * the mode was "off" (mode off stamps no cart and processes no order), a draft converted then, or an
 * order created around the order.placed run (a lost run, a script calling the order module). Such an
 * order is held like any other, never exempt, and nothing re-checks it: staff press Retry clearance
 * (the shopper gets a link) or make an override in the AgeCheck dashboard. An untracked order that
 * shipped in full already (fulfilled and shipped while checks were off, the normal use of off) has
 * nothing left to hold: it is counted (shipped), not alerted, and its panel refuses Retry clearance,
 * which would email its shopper and report its shipment as uncleared. A partly shipped one is alerted
 * (its hold still stops the rest). The scan walks orders in the order they last changed, from the
 * install, UNTRACKED_GRACE_MINUTES behind now (an order's own order.placed run comes first), keeping
 * its place in the settings. An order that changes again comes round again; the untracked_alerted
 * row the sweep writes for each order it alerts keeps that to one alert per order (at least once: a
 * record that cannot be written means the alert comes again). It does nothing while mode is "off":
 * then no untracked order is guarded, and the cursor must not pass orders the mode will hold once it
 * is back on.
 */
export async function alertUntrackedOrders(
  container: Container,
  deps: AgeCheckDeps,
  pg: PgLike,
  now: Date = new Date()
): Promise<{ scanned: number; alerted: number; shipped: number; error: number }> {
  const counts = { scanned: 0, alerted: 0, shipped: 0, error: 0 }
  if (deps.options.mode === "off") return counts
  const installedAt = await deps.installedAt()
  if (!installedAt) return counts
  const installed = installedAt.toISOString()
  let saved = parseCursor(await deps.settings.get(UNTRACKED_CURSOR_SETTING)) ?? { updated_at: installed, id: "" }
  const until = new Date(now.getTime() - UNTRACKED_GRACE_MINUTES * 60e3).toISOString()
  const exemptChannels = JSON.stringify(deps.options.exemptSalesChannelIds)
  const alerts = deps.untrackedAlerts
  let cursor = saved
  for (let page = 0; page < UNTRACKED_PAGES; page++) {
    const { rows } = await pg.raw(UNTRACKED_ORDERS_SQL, [installed, until, cursor.updated_at, cursor.id, exemptChannels, UNTRACKED_BATCH])
    let failed = false
    for (const row of rows as Array<{ id: string; created_at: string; updated_at: string }>) {
      try {
        if (!(await alerts?.has(row.id))) {
          const order = await loadOrder(container, row.id)
          if (order && order.status !== "canceled") {
            const requirement = evaluateRequirement(await orderSubject(container, order), deps.options, installedAt)
            if (requirement.guarded && !requirement.tracked) {
              if (await shippedInFull(container, order.id)) {
                // Nothing left to hold. Not recorded: an order that changes again is read again.
                counts.shipped++
              } else {
                await emitAlert(container, {
                  reason: "untracked_order",
                  level: "error",
                  order_id: order.id,
                  message:
                    "the order has no AgeCheck state (placed while checks were off, or before the plugin's run reached it); it stays held and nothing re-checks it: press Retry clearance on the order (the shopper gets a link) or make an override in the AgeCheck dashboard",
                  extra: { created_at: row.created_at, staff_order: requirement.staffOrder },
                })
                await alerts?.record(order.id, now)
                counts.alerted++
              }
            }
          }
        }
        counts.scanned++
        cursor = { updated_at: row.updated_at, id: row.id }
      } catch {
        // Stop here: the next sweep starts again at this order.
        counts.error++
        failed = true
        break
      }
    }
    // Saved after every page, so an error on a later one never rescans this one.
    if (cursor !== saved) {
      await deps.settings.set(UNTRACKED_CURSOR_SETTING, JSON.stringify(cursor))
      saved = cursor
    }
    if (failed || rows.length < UNTRACKED_BATCH) break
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
