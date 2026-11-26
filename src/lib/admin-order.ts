// What the admin order routes share: the order's summary under the plugin's rules.
import { canResend } from "./links"
import type { AgeCheckDeps } from "./deps"
import { loadOrder, orderRequirement, type AgeCheckOrder } from "./load"
import type { Requirement } from "./requirement"
import { agecheckSummary, unverifiedStaffOrder, type AgeCheckSummary } from "./summary"

type Container = { resolve: (key: string) => any }

export type AdminOrderView = {
  order: AgeCheckOrder
  requirement: Requirement
  summary: AgeCheckSummary | null
  unverifiedStaffOrder: boolean
  /** An order a process in mode "off" placed (off-marks.ts): never age-verified, so the widget warns. */
  placedWhileOff: boolean
}

export async function adminOrderView(container: Container, deps: AgeCheckDeps, orderId: string): Promise<AdminOrderView | null> {
  const order = await loadOrder(container, orderId)
  if (!order) return null
  const requirement = await orderRequirement(container, deps, order)
  return {
    order,
    requirement,
    summary: agecheckSummary(order, requirement, deps.options, canResend(order)),
    unverifiedStaffOrder: unverifiedStaffOrder(order, requirement),
    placedWhileOff: !requirement.guarded && requirement.reason === "placed_while_off" && order.status !== "canceled",
  }
}
