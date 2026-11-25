import { createStep, StepResponse } from "@medusajs/framework/workflows-sdk"
import { assertAgeCheckCleared } from "../../lib/fulfilment"

export type EnsureAgeCheckClearedStepInput = { order_id: string }

export const ensureAgeCheckClearedStepId = "ensure-agecheck-cleared"

/**
 * A workflow step for host or 3PL workflows that fulfil orders: fails with AgeCheckHeldError
 * (NOT_ALLOWED) unless the order is exempt or AgeCheck cleared it. Put it before any step that calls
 * a fulfilment provider. It consumes no hook, so it composes with any host workflow.
 */
export const ensureAgeCheckClearedStep = createStep(
  ensureAgeCheckClearedStepId,
  async (input: EnsureAgeCheckClearedStepInput, { container }) => {
    await assertAgeCheckCleared(container, input.order_id)
    return new StepResponse(void 0)
  }
)
