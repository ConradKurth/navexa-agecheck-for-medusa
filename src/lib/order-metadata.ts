import { Modules } from "@medusajs/framework/utils"
import { KEYS } from "./types"

type Container = { resolve: (key: string) => any }
type Metadata = Record<string, unknown> | null | undefined

const present = (v: unknown): v is string => typeof v === "string" && v !== ""

/**
 * Merges a metadata patch into the order and mirrors it on `order`. The order module merges
 * metadata and deletes a key sent as "" (Zavro relies on the same in production); the array form,
 * because updateOrders({ id, metadata }) reads as a selector.
 */
export async function writeOrderMetadata(
  container: Container,
  order: { id: string; metadata?: Record<string, unknown> | null },
  patch: Record<string, unknown>
): Promise<void> {
  const sent: Record<string, unknown> = {}
  const merged = { ...(order.metadata ?? {}) }
  for (const [k, v] of Object.entries(patch)) {
    if (v === "" || v === null || v === undefined) {
      sent[k] = ""
      delete merged[k]
    } else {
      sent[k] = v
      merged[k] = v
    }
  }
  await container.resolve(Modules.ORDER).updateOrders([{ id: order.id, metadata: sent }])
  order.metadata = merged
}

/**
 * Whether AgeCheck cleared the order: agecheck_status "cleared" as the release run writes it, always
 * with the verification it bound and agecheck_cleared_at. A bare "cleared" (typed on a draft,
 * imported, copied from another order) is not a clearance.
 */
export function isAgeCheckCleared(metadata: Metadata): boolean {
  const m = metadata ?? {}
  return m[KEYS.status] === "cleared" && present(m[KEYS.clearedAt]) && present(m[KEYS.verificationId])
}

/** The plugin's keys a release run can have written before the order was bound to a verification. */
const UNBOUND_KEYS: ReadonlySet<string> = new Set([
  KEYS.reason,
  KEYS.createAttempt,
  KEYS.sweepExpiredAt,
  KEYS.retriedBy,
  KEYS.retriedAt,
  KEYS.shipmentReportedAt,
  KEYS.shippedUnclearedAt,
])
const PLUGIN_KEYS: ReadonlySet<string> = new Set(Object.values(KEYS))
const BOUND_STATUSES: ReadonlySet<unknown> = new Set(["held", "pending", "denied", "cleared"])
/** Before binding a run writes only held (checkout's stamp, or its first step) or denied (non-US, bound elsewhere). */
const UNBOUND_STATUSES: ReadonlySet<unknown> = new Set(["held", "denied"])

/**
 * The plugin's own keys on an order that no release run can have written there (design §5.2 step 5,
 * the Woo plugin's Binding::forget_foreign), dropped before every run so the run never acts on them:
 * - no verification bound: every key except agecheck_status "held" or "denied" and the keys a run
 *   records before it binds (a "cleared", "pending", attached or clearance-key state is foreign);
 * - bound: a status the plugin never writes, including "cleared" without agecheck_cleared_at.
 * Other agecheck_* names are left alone: the plugin never reads them.
 */
export function foreignAgeCheckKeys(metadata: Metadata): string[] {
  const m = metadata ?? {}
  const bound = present(m[KEYS.verificationId])
  return Object.keys(m)
    .filter((k) => PLUGIN_KEYS.has(k) && k !== KEYS.verificationId && m[k] !== "" && m[k] !== null && m[k] !== undefined)
    .filter((k) => {
      if (k === KEYS.status) {
        const status = m[k]
        if (!bound) return !UNBOUND_STATUSES.has(status)
        return !BOUND_STATUSES.has(status) || (status === "cleared" && !present(m[KEYS.clearedAt]))
      }
      return !bound && !UNBOUND_KEYS.has(k)
    })
    .sort()
}
