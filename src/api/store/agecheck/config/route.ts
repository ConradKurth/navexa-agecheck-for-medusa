import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { agecheckDeps } from "../../../../lib/deps"

// GET /store/agecheck/config — what a storefront needs to word its age copy and pick its flow: the mode
// and the store's minimum age (from AgeCheck; null while unknown). Auth: publishable key.
export async function GET(req: MedusaRequest, res: MedusaResponse): Promise<void> {
  const deps = agecheckDeps(req.scope)
  let minimumAge: number | null = null
  if (deps.options.mode !== "off") {
    try {
      minimumAge = (await deps.integrationInfo("start"))?.minimumAge ?? null
    } catch {
      minimumAge = null
    }
  }
  res.set("Cache-Control", "public, max-age=300")
  res.json({ v: 1, mode: deps.options.mode, minimum_age: minimumAge })
}
