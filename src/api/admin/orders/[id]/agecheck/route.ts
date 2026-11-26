import type { AuthenticatedMedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { adminOrderView } from "../../../../../lib/admin-order"
import { agecheckDeps } from "../../../../../lib/deps"

// GET /admin/orders/:id/agecheck — the order's AgeCheck state (null if the plugin neither guards nor touched
// it), whether retry and resend are allowed, whether it is a staff order the merchant exempted or an
// order placed while mode was "off", and whether the fulfilment key is a test key. Auth: admin
export async function GET(req: AuthenticatedMedusaRequest, res: MedusaResponse): Promise<void> {
  const deps = agecheckDeps(req.scope)
  const view = await adminOrderView(req.scope, deps, req.params.id)
  if (!view) {
    res.status(404).json({ code: "not_found", message: "Order not found." })
    return
  }
  let testMode: boolean | null = null
  try {
    const info = await deps.integrationInfo("fulfillment")
    testMode = info ? !info.livemode : null
  } catch {
    testMode = null
  }
  res.json({ agecheck: view.summary, unverified_staff_order: view.unverifiedStaffOrder, placed_while_off: view.placedWhileOff, test_mode: testMode })
}
