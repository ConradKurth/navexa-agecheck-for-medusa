import type { MedusaContainer } from "@medusajs/framework/types"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { agecheckDeps } from "../lib/deps"
import { emitAlert } from "../lib/events"
import { reportShippedOrders } from "../lib/jobs"
import { isLockTimeout, withLock } from "../lib/lock"

// Daily: report every guarded order shipped in the last 14 days that AgeCheck has not acknowledged.
export default async function agecheckReportShipmentsJob(container: MedusaContainer) {
  const logger = container.resolve(ContainerRegistrationKeys.LOGGER)
  try {
    await withLock(container, "agecheck:job:report-shipments", 1, async () => {
      const counts = await reportShippedOrders(container, agecheckDeps(container), container.resolve(ContainerRegistrationKeys.PG_CONNECTION))
      const summary = Object.entries(counts).map(([k, v]) => `${k}=${v}`).join(" ")
      if (!counts.error) {
        logger.info(`agecheck-report-shipments: ${summary}`)
        return
      }
      logger.warn(`agecheck-report-shipments: ${summary}`)
      await emitAlert(container, {
        reason: "report_shipments_job",
        level: "warning",
        message: "the shipment backfill could not report every order",
        extra: counts,
      })
    })
  } catch (err) {
    if (!isLockTimeout(err)) throw err
    logger.info("agecheck-report-shipments: another instance is running it")
  }
}

export const config = {
  name: "navexa-agecheck-report-shipments",
  schedule: "41 7 * * *",
}
