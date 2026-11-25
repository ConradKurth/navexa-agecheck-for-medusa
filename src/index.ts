// Public API of @navexa/agecheck-medusa for host code. The plugin itself (routes, middlewares,
// subscribers, jobs, the module and the admin extensions) is loaded by Medusa from
// `plugins: [{ resolve: "@navexa/agecheck-medusa", options }]`; nothing here is needed for that.
import { agecheckDeps as depsOf } from "./lib/deps"

export { agecheckValidateCompleteCart, AgeCheckRefusedError, decideCheckout, forgedCartKeys } from "./lib/validate"
export type { AgeCheckValidateInput, ValidateDecision } from "./lib/validate"
export { assertAgeCheckCleared, AgeCheckHeldError, orderHoldState } from "./lib/fulfilment"
export type { HoldState } from "./lib/fulfilment"
export { ensureAgeCheckClearedStep, ensureAgeCheckClearedStepId } from "./workflows/steps/ensure-agecheck-cleared"
export type { EnsureAgeCheckClearedStepInput } from "./workflows/steps/ensure-agecheck-cleared"
export { resolveOptions, AgeCheckOptionsError, DEFAULT_RATE_LIMITS } from "./lib/options"
export type { AgeCheckPluginOptions, ResolvedOptions, ExemptMetadataRule, RateLimitName } from "./lib/options"
export { AGECHECK_EVENTS } from "./lib/events"
export type { AgeCheckAlert, AgeCheckAlertReason } from "./lib/events"
export { agecheckDeps, NAVEXA_AGECHECK_MODULE } from "./lib/deps"
export type { AgeCheckDeps } from "./lib/deps"
export { KEYS as AGECHECK_ORDER_KEYS, AGECHECK_STATUS_KEY, AGECHECK_VERIFICATION_ID_KEY, AGECHECK_METADATA_PREFIX } from "./lib/types"
export type { AgeCheckHoldStatus } from "./lib/types"
export { evaluateRequirement, isTracked } from "./lib/requirement"
export type { Requirement, RequirementSubject } from "./lib/requirement"
export { attachAndRelease, retryClearance } from "./lib/release"
export type { AgeCheckOutcome } from "./lib/release"
export type { StartAnswer, StartStatus } from "./lib/start"

/** The plugin's mode for host code (e.g. a storefront config route): "pre-payment", "after-payment" or "off". */
export function agecheckMode(container: { resolve: (key: string) => any }): "pre-payment" | "after-payment" | "off" {
  return depsOf(container).options.mode
}
