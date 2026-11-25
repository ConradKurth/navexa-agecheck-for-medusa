import { Modules } from "@medusajs/framework/utils"

type Container = { resolve: (key: string) => any }

/**
 * Merges a metadata patch into the order and mirrors it on `order`. The order module merges
 * metadata and deletes a key sent as "" (Zavro relies on the same in production); the array form,
 * because updateOrders({ id, metadata }) reads as a selector.
 */
export async function writeOrderMetadata(
  container: Container,
  order: { id: string; metadata?: Record<string, unknown> | null },
  patch: Record<string, unknown>
): Promise<void> {
  const sent: Record<string, unknown> = {}
  const merged = { ...(order.metadata ?? {}) }
  for (const [k, v] of Object.entries(patch)) {
    if (v === "" || v === null || v === undefined) {
      sent[k] = ""
      delete merged[k]
    } else {
      sent[k] = v
      merged[k] = v
    }
  }
  await container.resolve(Modules.ORDER).updateOrders([{ id: order.id, metadata: sent }])
  order.metadata = merged
}
