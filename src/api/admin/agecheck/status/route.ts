import type { AuthenticatedMedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { agecheckDeps } from "../../../../lib/deps"
import { agecheckStatus } from "../../../../lib/status"

// GET /admin/agecheck/status — both API keys as AgeCheck reads them (mode, scopes, organization, display
// name, minimum age, whether the return URL's origin is allowed), the plugin settings, the last webhook
// and the configuration problems found. Never a secret. Auth: admin
export async function GET(req: AuthenticatedMedusaRequest, res: MedusaResponse): Promise<void> {
  res.json(await agecheckStatus(req.scope, agecheckDeps(req.scope)))
}
