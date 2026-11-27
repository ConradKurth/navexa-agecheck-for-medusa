// What the admin order routes share: the order's summary under the plugin's rules.
import { canResend } from "./links"
import type { AgeCheckDeps } from "./deps"
import { loadOrder, orderSubject, shippedInFull, type AgeCheckOrder } from "./load"
import { evaluateRequirement, type Requirement } from "./requirement"
import { agecheckSummary, unverifiedStaffOrder, type AgeCheckSummary } from "./summary"

type Container = { resolve: (key: string) => any }

export type AdminOrderView = {
  order: AgeCheckOrder
  requirement: Requirement
  summary: AgeCheckSummary | null
  unverifiedStaffOrder: boolean
}

export async function adminOrderView(container: Container, deps: AgeCheckDeps, orderId: string): Promise<AdminOrderView | null> {
  const order = await loadOrder(container, orderId)
  if (!order) return null
  const requirement = evaluateRequirement(await orderSubject(container, order), deps.options, await deps.installedAt())
  // Only an untracked order needs it: one that shipped in full while checks were off is not retried.
  const shipped = requirement.guarded && !requirement.tracked && order.status !== "canceled" ? await shippedInFull(container, order.id) : false
  return {
    order,
    requirement,
    summary: agecheckSummary(order, requirement, deps.options, canResend(order), shipped),
    unverifiedStaffOrder: unverifiedStaffOrder(order, requirement),
  }
}
