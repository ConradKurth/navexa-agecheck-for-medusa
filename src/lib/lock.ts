// Per-key locks over Medusa's locking module (in-memory by default, Redis when the host configures
// it), so the order.placed subscriber, the webhook, the sweep and admin actions never interleave
// their read-modify-write metadata merges. Without a locking module the function just runs.
import { Modules } from "@medusajs/framework/utils"

type Container = { resolve: (key: string) => any }

export async function withLock<T>(container: Container, key: string, timeoutSeconds: number, fn: () => Promise<T>): Promise<T> {
  let locking: any
  try {
    locking = container.resolve(Modules.LOCKING)
  } catch {
    locking = undefined
  }
  if (!locking?.execute) return fn()
  return locking.execute(key, fn, { timeout: timeoutSeconds })
}

export const orderLockKey = (orderId: string) => `agecheck:order:${orderId}`
export const cartLockKey = (cartId: string) => `agecheck:cart:${cartId}`

/** The locking module's answer when another run held the lock past the wait. */
export const isLockTimeout = (err: unknown): boolean => err instanceof Error && /Timed-out acquiring lock/i.test(err.message)
