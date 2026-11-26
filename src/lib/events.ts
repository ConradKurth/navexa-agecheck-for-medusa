// Events the plugin emits for the host (no Sentry dependency in the plugin): subscribe to
// `agecheck.alert` to page someone, and to `agecheck.order_status_changed` to react to holds.
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"

export const AGECHECK_EVENTS = {
  ORDER_STATUS_CHANGED: "agecheck.order_status_changed",
  ALERT: "agecheck.alert",
} as const

export type AgeCheckAlertReason =
  | "release_error"
  | "sweep_expired"
  | "test_mode_checkout"
  | "test_mode_clearance"
  | "hosted_session_failed"
  | "validate_not_wired"
  | "shipped_uncleared"
  | "report_shipment_failed"
  | "report_shipments_job"
  | "links_blocked"
  | "denied_cancel_failed"
  | "hold_stale"
  | "review"
  | "foreign_state"
  /** A guarded order with no AgeCheck state at all, which nothing re-checks (the release sweep, once per order). */
  | "untracked_order"

export type AgeCheckAlert = {
  reason: AgeCheckAlertReason
  /** "warning" for a held order a person should look at, "error" for one nothing will resolve. */
  level: "warning" | "error"
  message: string
  order_id?: string
  verification_id?: string
  code?: string
  rpc?: string
  /** Extra ids and counters only; never identity or address data. */
  extra?: Record<string, unknown>
}

type Container = { resolve: (key: string) => any }

function logger(container: Container): { info: (m: string) => void; warn: (m: string) => void; error: (m: string) => void } {
  try {
    return container.resolve(ContainerRegistrationKeys.LOGGER)
  } catch {
    return console
  }
}

async function emit(container: Container, name: string, data: Record<string, unknown>): Promise<void> {
  try {
    await container.resolve(Modules.EVENT_BUS).emit({ name, data })
  } catch {
    // An event the host cannot take must never fail the AgeCheck path.
  }
}

/** Logs and emits `agecheck.alert`. Never throws. */
export async function emitAlert(container: Container, alert: AgeCheckAlert): Promise<void> {
  const log = logger(container)
  const line = `agecheck alert ${alert.reason}${alert.order_id ? ` order=${alert.order_id}` : ""}: ${alert.message}`
  try {
    if (alert.level === "error") log.error(line)
    else log.warn(line)
  } catch {
    // Logging must not fail the caller.
  }
  await emit(container, AGECHECK_EVENTS.ALERT, alert as unknown as Record<string, unknown>)
}

/** Emits `agecheck.order_status_changed` (and core `order.updated` when asked to). Never throws. */
export async function emitStatusChanged(
  container: Container,
  data: { order_id: string; status: string; reason: string | null },
  emitOrderUpdated: boolean
): Promise<void> {
  await emit(container, AGECHECK_EVENTS.ORDER_STATUS_CHANGED, data)
  if (emitOrderUpdated) await emit(container, "order.updated", { id: data.order_id })
}

/** core order.updated alone (a cleared order's re-sent webhook only re-drives the host's OMS sync). */
export async function emitOrderUpdatedEvent(container: Container, orderId: string): Promise<void> {
  await emit(container, "order.updated", { id: orderId })
}

export { logger as agecheckLogger }
