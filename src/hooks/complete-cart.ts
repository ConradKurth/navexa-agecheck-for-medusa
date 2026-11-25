// Opt-in registration of the AgeCheck check as completeCartWorkflow's validate hook, for a host that
// has no validate hook of its own. A workflow hook takes exactly one handler (a second registration
// throws at boot), so this file lives outside the auto-loaded src/workflows directory and registers
// only when the host imports it:
//
//   // src/workflows/hooks/agecheck.ts
//   import "@navexa/agecheck-medusa/hooks/complete-cart"
//
// A host with its own validate hook calls agecheckValidateCompleteCart from it instead.
import { completeCartWorkflow } from "@medusajs/medusa/core-flows"
import { agecheckValidateCompleteCart } from "../lib/validate"

completeCartWorkflow.hooks.validate(agecheckValidateCompleteCart)

export {}
