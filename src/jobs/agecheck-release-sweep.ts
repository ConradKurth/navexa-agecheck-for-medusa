import type { MedusaContainer } from "@medusajs/framework/types"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { agecheckDeps } from "../lib/deps"
import { sweepHeldOrders } from "../lib/jobs"
import { isLockTimeout, withLock } from "../lib/lock"

// Every 15 minutes: re-run held and pending orders the subscriber or webhook did not resolve. One
// instance at a time (the locking module; Redis-backed when the host configures it).
export default async function agecheckReleaseSweepJob(container: MedusaContainer) {
  const logger = container.resolve(ContainerRegistrationKeys.LOGGER)
  try {
    await withLock(container, "agecheck:job:sweep", 1, async () => {
      const counts = await sweepHeldOrders(container, agecheckDeps(container), container.resolve(ContainerRegistrationKeys.PG_CONNECTION))
      const summary = Object.entries(counts).map(([k, v]) => `${k}=${v}`).join(" ")
      if (counts.error) logger.warn(`agecheck-release-sweep: ${summary}`)
      else logger.info(`agecheck-release-sweep: ${summary}`)
    })
  } catch (err) {
    if (!isLockTimeout(err)) throw err
    logger.info("agecheck-release-sweep: another instance is running it")
  }
}

export const config = {
  name: "navexa-agecheck-release-sweep",
  schedule: "*/15 * * * *",
}
