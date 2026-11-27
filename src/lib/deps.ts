// What the AgeCheck code paths need from the plugin's module: options, the two clients, the cached
// integration info and the cart-check store. Routes, subscribers, jobs and the validate hook get it
// from the module service (agecheckDeps); unit tests build it from fakes.
import type { AgeCheckClient } from "./client"
import type { ResolvedOptions } from "./options"
import type { GetIntegrationInfoResponse } from "./types"

export const NAVEXA_AGECHECK_MODULE = "navexa_agecheck"

export type KeyKind = "start" | "fulfillment"

export type CartCheckStatus = "none" | "pending" | "passed" | "failed"

export type CartCheckRow = {
  id: string
  cart_id: string
  ship_to_hash: string
  verification_id: string | null
  status: CartCheckStatus
  pass_class: string | null
  livemode: boolean | null
  start_count: number
  passed_at: Date | string | null
  created_at?: Date | string
  updated_at?: Date | string
}

export type CartCheckPatch = Partial<Omit<CartCheckRow, "id" | "cart_id" | "ship_to_hash" | "created_at" | "updated_at">>

export interface CartCheckStore {
  find(cartId: string, shipToHash: string): Promise<CartCheckRow | null>
  listForCart(cartId: string): Promise<CartCheckRow[]>
  create(row: Pick<CartCheckRow, "cart_id" | "ship_to_hash"> & CartCheckPatch): Promise<CartCheckRow>
  update(id: string, patch: CartCheckPatch): Promise<CartCheckRow>
  /** Deletes rows created before `before`; answers how many. */
  deleteOlderThan(before: Date): Promise<number>
}

export interface SettingStore {
  get(key: string): Promise<string | null>
  set(key: string, value: string): Promise<void>
}

/** The key of the release sweep's record that it alerted an untracked order (a settings row). */
export const UNTRACKED_ALERTED_KEY = (orderId: string) => `untracked_alerted:${orderId}`

/**
 * The release sweep's record of the untracked orders it alerted (one row per order, key
 * UNTRACKED_ALERTED_KEY), so it alerts each once.
 */
export interface UntrackedAlertStore {
  has(orderId: string): Promise<boolean>
  /** The first record stays (a repeat is no error). */
  record(orderId: string, at: Date): Promise<void>
}

export type AgeCheckDeps = {
  options: ResolvedOptions
  /** The client for a key; null when the key is not configured. */
  client(kind: KeyKind): AgeCheckClient | null
  /** GetIntegrationInfo for a key, cached (1 h on success, 1 min on failure); null when unknown (fail closed). */
  integrationInfo(kind: KeyKind): Promise<GetIntegrationInfoResponse | null>
  cartChecks: CartCheckStore
  settings: SettingStore
  /** When the plugin was installed (orders created before it are left alone); null when unknown. */
  installedAt(): Promise<Date | null>
  /**
   * 0.1.1. The release sweep's record of the untracked orders it alerted. Optional, so deps built the
   * 0.1.0 way still fit: without it, an untracked order is alerted each time the scan reaches it.
   */
  untrackedAlerts?: UntrackedAlertStore
}

type Container = { resolve: (key: string) => any }

/** The plugin's dependencies from its module service. Throws when the plugin is not registered. */
export function agecheckDeps(container: Container): AgeCheckDeps {
  const service = container.resolve(NAVEXA_AGECHECK_MODULE)
  return service.deps() as AgeCheckDeps
}
