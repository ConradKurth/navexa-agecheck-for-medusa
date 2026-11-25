// The one AgeCheck key a cart carries: agecheck_status "held", so the order inherits it at creation
// and an external OMS holds it from the first sync. Written through the cart module service (not the
// store route, whose metadata guard refuses agecheck_* keys), which emits no event, so the cart
// subscriber never loops. Any other agecheck_* key on a cart is dropped (legacy Zavro keys self-heal).
import { Modules } from "@medusajs/framework/utils"
import { AGECHECK_METADATA_PREFIX, AGECHECK_STATUS_KEY } from "./types"

type Container = { resolve: (key: string) => any }

/** The cart metadata with the stamp set (stamp true) or removed, and no other agecheck_* key. */
export function stampedMetadata(current: Record<string, unknown> | null | undefined, stamp: boolean): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(current ?? {})) if (!k.startsWith(AGECHECK_METADATA_PREFIX)) out[k] = v
  if (stamp) out[AGECHECK_STATUS_KEY] = "held"
  return out
}

/** Whether the metadata already is what stampedMetadata would write. */
export function stampIsCurrent(current: Record<string, unknown> | null | undefined, stamp: boolean): boolean {
  const keys = Object.keys(current ?? {}).filter((k) => k.startsWith(AGECHECK_METADATA_PREFIX))
  if (!stamp) return keys.length === 0
  return keys.length === 1 && current?.[AGECHECK_STATUS_KEY] === "held"
}

/**
 * The metadata patch the cart module merges (Medusa's mergeMetadata: a key sent as "" is deleted,
 * every other key is kept): the stamp, and "" for every other agecheck_* key.
 */
export function stampPatch(current: Record<string, unknown> | null | undefined, stamp: boolean): Record<string, unknown> {
  const patch: Record<string, unknown> = {}
  for (const k of Object.keys(current ?? {})) if (k.startsWith(AGECHECK_METADATA_PREFIX)) patch[k] = ""
  if (stamp) patch[AGECHECK_STATUS_KEY] = "held"
  return patch
}

export async function stampCart(container: Container, cartId: string, current: Record<string, unknown> | null | undefined, stamp: boolean): Promise<void> {
  if (stampIsCurrent(current, stamp)) return
  const cartModule = container.resolve(Modules.CART)
  await cartModule.updateCarts(cartId, { metadata: stampPatch(current, stamp) })
}
