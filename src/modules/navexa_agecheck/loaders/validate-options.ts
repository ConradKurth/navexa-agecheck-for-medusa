import type { LoaderOptions } from "@medusajs/framework/types"
import { resolveOptions } from "../../../lib/options"

/**
 * Validates the plugin options at boot, so a bad config (a missing key, the same key twice, a return
 * URL that is not https) fails before the first checkout instead of at it.
 */
export default async function validateOptionsLoader({ options }: LoaderOptions): Promise<void> {
  resolveOptions(options)
}
