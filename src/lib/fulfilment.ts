// "May this order ship?" for the fulfilment block and for in-process callers. Held is computed by the
// plugin's own rules, not only read from metadata: a guarded order without the key counts as held,
// which closes the "absent key = not held" gap an external OMS rule has. Exempt orders pass; a guarded
// one ships only on agecheck_status "cleared" as the release run records it (with the bound
// verification and agecheck_cleared_at), never on a bare "cleared" typed somewhere else.
import { MedusaError } from "@medusajs/framework/utils"
import { agecheckDeps, type AgeCheckDeps } from "./deps"
import { loadOrder, orderSubject } from "./load"
import { heldMessage } from "./messages"
import { isAgeCheckCleared } from "./order-metadata"
import { evaluateRequirement } from "./requirement"
import { KEYS } from "./types"

type Container = { resolve: (key: string) => any }

export type HoldState = { cleared: boolean; status: string; reason: string | null; guarded: boolean }

/** The order's hold state; null when the order does not exist. Throws when it cannot be read. */
export async function orderHoldState(container: Container, deps: AgeCheckDeps, orderId: string): Promise<HoldState | null> {
  const order = await loadOrder(container, orderId)
  if (!order) return null
  const requirement = evaluateRequirement(await orderSubject(container, order), deps.options, await deps.installedAt())
  if (!requirement.guarded) return { cleared: true, status: "exempt", reason: requirement.reason, guarded: false }
  const m = order.metadata ?? {}
  const cleared = isAgeCheckCleared(m)
  const raw = typeof m[KEYS.status] === "string" && m[KEYS.status] ? (m[KEYS.status] as string) : "held"
  const status = raw === "cleared" && !cleared ? "held" : raw
  const reason = typeof m[KEYS.reason] === "string" && m[KEYS.reason] ? (m[KEYS.reason] as string) : null
  return { cleared, status, reason, guarded: true }
}

/** Thrown by assertAgeCheckCleared for an order AgeCheck holds. */
export class AgeCheckHeldError extends MedusaError {
  readonly code = "agecheck_held"
  constructor(
    readonly orderId: string,
    readonly status: string
  ) {
    super(MedusaError.Types.NOT_ALLOWED, heldMessage(status))
    this.name = "AgeCheckHeldError"
  }
}

/**
 * For code that fulfils orders in-process (another plugin, a 3PL integration calling
 * createOrderFulfillmentWorkflow directly), out of reach of the plugin's route middleware: throws
 * AgeCheckHeldError unless the order is exempt or cleared. A missing order passes (nothing to ship).
 */
export async function assertAgeCheckCleared(container: Container, orderId: string): Promise<void> {
  const state = await orderHoldState(container, agecheckDeps(container), orderId)
  if (state && !state.cleared) throw new AgeCheckHeldError(orderId, state.status)
}
