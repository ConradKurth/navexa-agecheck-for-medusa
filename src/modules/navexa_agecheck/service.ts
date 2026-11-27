import { MedusaService } from "@medusajs/framework/utils"
import { createAgeCheckClient, type AgeCheckClient } from "../../lib/client"
import { UNTRACKED_ALERTED_KEY, type AgeCheckDeps, type CartCheckPatch, type CartCheckRow, type KeyKind, type UntrackedAlertStore } from "../../lib/deps"
import { resolveOptions, type ResolvedOptions } from "../../lib/options"
import type { GetIntegrationInfoResponse } from "../../lib/types"
import CartCheck from "./models/cart-check"
import Setting from "./models/setting"

const INFO_TTL_MS = 60 * 60 * 1000
const INFO_FAILURE_TTL_MS = 60 * 1000
export const INSTALLED_AT_SETTING = "installed_at"

type InfoEntry = { at: number; ttl: number; value: GetIntegrationInfoResponse | null; pending?: Promise<GetIntegrationInfoResponse | null> }

/**
 * The navexa_agecheck module: the validated plugin options, the start and fulfilment clients, a
 * GetIntegrationInfo cache per key (fail closed: an unknown mode never admits or releases), and the
 * cart-check and settings tables (the settings table also holds the release sweep's untracked-order
 * cursor and its alert records).
 */
class NavexaAgeCheckModuleService extends MedusaService({ CartCheck, Setting }) {
  protected readonly options_: ResolvedOptions
  protected readonly clients_ = new Map<KeyKind, AgeCheckClient | null>()
  protected readonly info_ = new Map<KeyKind, InfoEntry>()
  protected installedAt_: Date | null = null

  constructor(container: Record<string, unknown>, options: unknown) {
    // eslint-disable-next-line prefer-rest-params
    super(...arguments)
    this.options_ = resolveOptions(options)
  }

  getOptions(): ResolvedOptions {
    return this.options_
  }

  getClient(kind: KeyKind): AgeCheckClient | null {
    if (!this.clients_.has(kind)) {
      const apiKey = kind === "start" ? this.options_.startApiKey : this.options_.fulfillmentApiKey
      this.clients_.set(
        kind,
        apiKey
          ? createAgeCheckClient({
              baseUrl: this.options_.apiUrl,
              apiKey,
              timeoutMs: this.options_.timeoutMs,
              userAgent: "navexa-agecheck-medusa/0.1",
            })
          : null
      )
    }
    return this.clients_.get(kind) ?? null
  }

  async getIntegrationInfo(kind: KeyKind, opts: { fresh?: boolean } = {}): Promise<GetIntegrationInfoResponse | null> {
    const now = Date.now()
    const cached = this.info_.get(kind)
    if (!opts.fresh && cached && now - cached.at < cached.ttl) return cached.value
    if (cached?.pending) return cached.pending
    const client = this.getClient(kind)
    if (!client) return null
    const origin = this.options_.returnUrl ? new URL(this.options_.returnUrl).origin : undefined
    const pending = client
      .getIntegrationInfo(origin)
      .then((value) => {
        this.info_.set(kind, { at: Date.now(), ttl: INFO_TTL_MS, value })
        return value
      })
      .catch(() => {
        // Fail closed for a minute (Woo Mode.php): an unknown mode never admits or releases.
        this.info_.set(kind, { at: Date.now(), ttl: INFO_FAILURE_TTL_MS, value: null })
        return null
      })
    this.info_.set(kind, { at: cached?.at ?? 0, ttl: 0, value: cached?.value ?? null, pending })
    return pending
  }

  async getSetting(key: string): Promise<string | null> {
    const [row] = await this.listSettings({ key }, { take: 1 })
    return row ? (row as { value: string }).value : null
  }

  async setSetting(key: string, value: string): Promise<void> {
    const [row] = await this.listSettings({ key }, { take: 1 })
    if (row) await this.updateSettings({ id: (row as { id: string }).id, value })
    else await this.createSettings({ key, value })
  }

  /**
   * Inserts a row unless the key has one: the first write stays. Two processes inserting the same key
   * at once is no error (the unique index on key refuses the second insert; the row it lost to is there).
   */
  protected async insertSetting_(key: string, value: string): Promise<void> {
    const exists = async () => (await this.listSettings({ key }, { take: 1, select: ["id"] })).length > 0
    if (await exists()) return
    try {
      await this.createSettings({ key, value })
    } catch (err) {
      if (!(await exists())) throw err
    }
  }

  /** The release sweep's record of the untracked orders it alerted (lib/jobs.ts): one settings row per order. */
  untrackedAlertStore(): UntrackedAlertStore {
    return {
      has: async (orderId) => (await this.listSettings({ key: UNTRACKED_ALERTED_KEY(orderId) }, { take: 1, select: ["id"] })).length > 0,
      record: (orderId, at) => this.insertSetting_(UNTRACKED_ALERTED_KEY(orderId), at.toISOString()),
    }
  }

  /** When the plugin was installed: the migration records it; a host that skipped it gets now. */
  async getInstalledAt(): Promise<Date | null> {
    if (this.installedAt_) return this.installedAt_
    try {
      const stored = await this.getSetting(INSTALLED_AT_SETTING)
      const parsed = stored ? new Date(stored) : null
      if (parsed && !Number.isNaN(parsed.getTime())) {
        this.installedAt_ = parsed
        return parsed
      }
      const now = new Date()
      await this.setSetting(INSTALLED_AT_SETTING, now.toISOString())
      this.installedAt_ = now
      return now
    } catch {
      return null
    }
  }

  deps(): AgeCheckDeps {
    const toRow = (r: unknown) => r as CartCheckRow
    return {
      options: this.options_,
      client: (kind) => this.getClient(kind),
      integrationInfo: (kind) => this.getIntegrationInfo(kind),
      installedAt: () => this.getInstalledAt(),
      settings: { get: (k) => this.getSetting(k), set: (k, v) => this.setSetting(k, v) },
      untrackedAlerts: this.untrackedAlertStore(),
      cartChecks: {
        find: async (cartId, shipToHash) => {
          const [row] = await this.listCartChecks({ cart_id: cartId, ship_to_hash: shipToHash }, { take: 1 })
          return row ? toRow(row) : null
        },
        listForCart: async (cartId) => (await this.listCartChecks({ cart_id: cartId }, { order: { updated_at: "DESC" } })).map(toRow),
        create: async (row) => toRow(await this.createCartChecks(row as any)),
        update: async (id, patch: CartCheckPatch) => toRow(await this.updateCartChecks({ id, ...(patch as any) })),
        deleteOlderThan: async (before) => {
          const rows = await this.listCartChecks({ created_at: { $lt: before } } as any, { select: ["id"], take: 500 })
          if (rows.length) await this.deleteCartChecks(rows.map((r: { id: string }) => r.id))
          return rows.length
        },
      },
    }
  }
}

export default NavexaAgeCheckModuleService
