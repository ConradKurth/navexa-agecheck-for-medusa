// The host's OWN completeCartWorkflow validate hook (Zavro's case): a hook takes one handler, so the
// host calls the plugin's check from it. Booting this app proves the plugin registers no validate
// hook of its own (a second handler would throw "Cannot define multiple hook handlers").
import { completeCartWorkflow } from "@medusajs/medusa/core-flows"
import { agecheckValidateCompleteCart } from "@navexa/agecheck-medusa"

completeCartWorkflow.hooks.validate(async ({ input, cart }, { container }) => {
  ;(globalThis as { __hostValidateRuns?: number }).__hostValidateRuns = ((globalThis as { __hostValidateRuns?: number }).__hostValidateRuns ?? 0) + 1
  await agecheckValidateCompleteCart({ input, cart }, { container })
})
