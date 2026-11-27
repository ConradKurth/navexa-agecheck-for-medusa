// Test doubles (port of Zavro lib/agecheck/__tests__/fake-agecheck.ts, extended): an AgeCheck that
// keeps the engine's semantics (24h idempotent replay of every answer, a key reused with another
// request is INVALID_ARGUMENT, one binding per verification, a single-use clearance), a Medusa
// container with a serializing per-key lock and in-memory orders/carts/shipping options, and the
// plugin's dependencies over in-memory stores.
import { mergeMetadata } from "@medusajs/framework/utils"
import { AgeCheckError } from "../client"
import type { AgeCheckDeps, CartCheckRow, KeyKind } from "../deps"
import type { AgeCheckCart, AgeCheckOrder } from "../load"
import { OFF_MARK_KEY, ON_SEEN_KEY, ON_SEEN_PREFIX, reservedSettingError, UNTRACKED_ALERTED_KEY } from "../off-marks"
import { resolveOptions, type AgeCheckPluginOptions } from "../options"
import type { GetIntegrationInfoResponse } from "../types"

export type FakeState = "passed" | "failed" | "held" | "needs_doc" | "doc_pending" | "created"

export type FakeVerification = {
  id: string
  state: FakeState
  passClass?: string
  orderId?: string
  shipTo?: string
  intendedShipTo?: string
  consumed?: boolean
  /** false: a test-mode verification; every answer then omits livemode, as Connect JSON does. */
  livemode?: boolean
  decidedAt?: string
}

const STATUS: Record<FakeState, string> = {
  passed: "VERIFICATION_STATUS_PASSED",
  failed: "VERIFICATION_STATUS_FAILED",
  held: "VERIFICATION_STATUS_HELD",
  needs_doc: "VERIFICATION_STATUS_NEEDS_DOC",
  doc_pending: "VERIFICATION_STATUS_DOC_PENDING",
  created: "VERIFICATION_STATUS_CREATED",
}

export const LIVE_START = "txk_1111111111111111111111111111111111111111111111111111111111111111"
export const LIVE_FULFIL = "txk_2222222222222222222222222222222222222222222222222222222222222222"

/** A fake engine over one or more verifications; `created` gets every CreateVerification's verification. */
export function fakeAgeCheck(first?: FakeVerification, opts: { createState?: FakeState; livemode?: boolean } = {}) {
  const all = new Map<string, FakeVerification>()
  if (first) all.set(first.id, first)
  const answers = new Map<string, { fingerprint: string; response: unknown }>()
  let next = 100
  const links: Array<{ verificationId: string; idempotencyKey: string; returnUrl?: string }> = []
  const shipments: Array<{ orderExternalId: string; shippedAt: Date }> = []
  const state = { createState: opts.createState ?? ("needs_doc" as FakeState), linksAnswer: null as null | (() => unknown) }

  async function idempotent<T>(rpc: string, req: { idempotencyKey: string }, work: () => T): Promise<T> {
    const { idempotencyKey, ...rest } = req
    const fingerprint = `${rpc}:${JSON.stringify(rest)}`
    const hit = answers.get(`${rpc}:${idempotencyKey}`)
    if (hit) {
      if (hit.fingerprint !== fingerprint) throw new AgeCheckError("invalid_argument", "idempotency key reused", 400, rpc)
      return hit.response as T
    }
    const response = work()
    answers.set(`${rpc}:${idempotencyKey}`, { fingerprint, response })
    return response
  }

  const live = (v: FakeVerification) => (v.livemode === false ? {} : { livemode: true })
  const message = (v: FakeVerification) => ({
    id: v.id,
    status: STATUS[v.state],
    ...(v.state === "passed" ? { passClass: v.passClass ?? "PASS_CLASS_DOC_ONLY" } : {}),
    ...(v.orderId ? { orderExternalId: v.orderId } : {}),
    ...(v.decidedAt ? { decidedAt: v.decidedAt } : {}),
    ...live(v),
  })
  const find = (id: string) => {
    const v = all.get(id)
    if (!v) throw new AgeCheckError("not_found", "agecheck: verification not found", 404, "GetVerification")
    return v
  }
  const boundTo = (orderId: string) => [...all.values()].find((v) => v.orderId === orderId)

  const client = {
    createVerification: jest.fn(async (req: any) =>
      idempotent("CreateVerification", req, () => {
        if (req.orderExternalId && boundTo(req.orderExternalId)) {
          throw new AgeCheckError("already_exists", "agecheck: order is already bound to a verification", 409, "CreateVerification")
        }
        const country = (req.shipTo ?? req.intendedShipTo)?.country
        if (country && country !== "US") throw new AgeCheckError("invalid_argument", "ship_to.country: AgeCheck verifies US addresses only", 400, "CreateVerification", "ship_to.country: AgeCheck verifies US addresses only")
        const v: FakeVerification = {
          id: `acv_${next++}`,
          state: state.createState,
          orderId: req.orderExternalId,
          shipTo: req.shipTo ? JSON.stringify(req.shipTo) : undefined,
          intendedShipTo: req.intendedShipTo ? JSON.stringify(req.intendedShipTo) : undefined,
          livemode: opts.livemode === false ? false : undefined,
          decidedAt: state.createState === "passed" ? new Date().toISOString() : undefined,
        }
        all.set(v.id, v)
        return { ...message(v), ...(v.state === "needs_doc" ? { hostedUrl: `https://agecheck.test/v/created-${v.id}` } : {}) }
      })
    ),
    getVerification: jest.fn(async (id: string) => message(find(id))),
    findByOrder: jest.fn(async (orderId: string) => {
      const v = boundTo(orderId)
      return v ? message(v) : null
    }),
    attachOrder: jest.fn(async (req: any) =>
      idempotent("AttachOrder", req, () => {
        const v = all.get(req.verificationId)
        if (!v) throw new AgeCheckError("not_found", "not found", 404, "AttachOrder")
        if (v.orderId) throw new AgeCheckError("failed_precondition", "agecheck: verification is already bound to an order", 400, "AttachOrder")
        if (v.intendedShipTo && v.intendedShipTo !== JSON.stringify(req.shipTo)) {
          throw new AgeCheckError("failed_precondition", "agecheck AttachOrder: ship_to_changed", 400, "AttachOrder", "ship_to_changed")
        }
        v.orderId = req.orderExternalId
        v.shipTo = JSON.stringify(req.shipTo)
        return message(v)
      })
    ),
    getClearance: jest.fn(async (req: any) =>
      idempotent("GetClearance", req, () => {
        const v = boundTo(req.orderExternalId)
        if (!v) return { decision: "CLEARANCE_DECISION_DENIED", reason: "no_verification", ...(opts.livemode === false ? {} : { livemode: true }) }
        const base = { verificationId: v.id, ...live(v) }
        if (v.shipTo !== JSON.stringify(req.shipTo)) return { ...base, decision: "CLEARANCE_DECISION_DENIED", reason: "ship_to_mismatch" }
        if (v.state === "passed") {
          if (v.consumed) return { ...base, decision: "CLEARANCE_DECISION_DENIED", reason: "replayed" }
          v.consumed = true
          return { ...base, decision: "CLEARANCE_DECISION_CLEARED", reason: "verified" }
        }
        if (v.state === "failed") return { ...base, decision: "CLEARANCE_DECISION_DENIED", reason: "not_verified" }
        return { ...base, decision: "CLEARANCE_DECISION_HOLD", reason: "pending" }
      })
    ),
    peekClearance: jest.fn(),
    reportShipment: jest.fn(async (orderExternalId: string, shippedAt: Date) => {
      shipments.push({ orderExternalId, shippedAt })
    }),
    createHostedSession: jest.fn(async (id: string, returnUrl?: string) => {
      const v = find(id)
      if (!["needs_doc", "doc_pending"].includes(v.state)) {
        throw new AgeCheckError("failed_precondition", "a hosted session needs a verification in needs_doc or doc_pending", 400, "CreateHostedSession")
      }
      return { hostedUrl: `https://agecheck.test/v/${id}${returnUrl ? `?ru=${encodeURIComponent(returnUrl)}` : ""}`, expiresAt: "2026-11-25T12:30:00Z" }
    }),
    sendVerificationLink: jest.fn(async (req: any) =>
      idempotent("SendVerificationLink", req, () => {
        if (state.linksAnswer) return state.linksAnswer() as any
        links.push({ verificationId: req.verificationId, idempotencyKey: req.idempotencyKey, returnUrl: req.returnUrl })
        return { linkId: `acl_${links.length}`, expiresAt: "2026-12-02T12:00:00Z", emailQueued: true }
      })
    ),
    revokeVerificationLinks: jest.fn(async () => 1),
    getIntegrationInfo: jest.fn(),
  }
  return { client, v: first as FakeVerification, all, answers, links, shipments, state }
}

export const SHIPPING = {
  first_name: "Ada",
  last_name: "Lovelace",
  address_1: "12 Main St",
  address_2: "",
  city: "Springfield",
  province: "us-ca",
  postal_code: "90210",
  country_code: "us",
}

export const SHIP_TO = { line1: "12 Main St", city: "Springfield", region: "CA", postalCode: "90210", country: "US" }

/** A storefront checkout order born held (the cart stamp), with a merchant key that must survive. */
export function checkoutOrder(metadata: Record<string, unknown> = {}, over: Partial<AgeCheckOrder> = {}): AgeCheckOrder {
  return {
    id: "order_01",
    status: "pending",
    created_at: "2026-11-25T11:00:00Z",
    email: "ada@example.com",
    customer_id: "cus_1",
    customer: { id: "cus_1", has_account: false },
    sales_channel_id: "sc_store",
    metadata: { agecheck_status: "held", on_hold: true, tags: ["vip"], ...metadata },
    shipping_address: { ...SHIPPING },
    billing_address: { ...SHIPPING },
    shipping_methods: [{ shipping_option_id: "so_ship" }],
    cart: { id: "cart_01" },
    ...over,
  }
}

export function checkoutCart(over: Partial<AgeCheckCart> = {}): AgeCheckCart {
  return {
    id: "cart_01",
    email: "ada@example.com",
    customer_id: "cus_1",
    sales_channel_id: "sc_store",
    completed_at: null,
    metadata: {},
    shipping_address: { ...SHIPPING },
    billing_address: { ...SHIPPING },
    shipping_methods: [{ shipping_option_id: "so_ship" }],
    ...over,
  }
}

const SHIPPING_OPTIONS = [
  { id: "so_ship", service_zone: { fulfillment_set: { type: "shipping" } } },
  { id: "so_pickup", service_zone: { fulfillment_set: { type: "pickup" } } },
]

const clone = <T,>(x: T): T => JSON.parse(JSON.stringify(x))

export function fakeContainer(
  orders: AgeCheckOrder[] = [],
  opts: { carts?: AgeCheckCart[]; failWrite?: (patch: Record<string, unknown>) => boolean; cancel?: jest.Mock } = {}
) {
  const db = new Map(orders.map((o) => [o.id, clone(o)]))
  const carts = new Map((opts.carts ?? []).map((c) => [c.id, clone(c)]))
  const writes: Array<{ id: string; metadata: Record<string, unknown> }> = []
  const cartWrites: Array<{ id: string; metadata: Record<string, unknown> }> = []
  const events: Array<{ name: string; data: any }> = []
  const chains = new Map<string, Promise<unknown>>()

  const updateOrders = jest.fn(async (rows: Array<{ id: string; metadata: Record<string, unknown> }>) => {
    for (const { id, metadata } of rows) {
      if (opts.failWrite?.(metadata)) throw new Error("database unavailable")
      const order = db.get(id)!
      order.metadata = mergeMetadata(order.metadata ?? {}, metadata)
      writes.push({ id, metadata })
    }
  })
  const updateCarts = jest.fn(async (id: string, data: { metadata: Record<string, unknown> }) => {
    const cart = carts.get(id)!
    cart.metadata = mergeMetadata(cart.metadata ?? {}, data.metadata)
    cartWrites.push({ id, metadata: data.metadata })
  })
  const graph = jest.fn(async ({ entity, filters }: { entity: string; filters: Record<string, any> }) => {
    if (entity === "order") {
      const order = db.get(filters.id)
      return { data: order ? [clone(order)] : [] }
    }
    if (entity === "cart") {
      const cart = carts.get(filters.id)
      return { data: cart ? [clone(cart)] : [] }
    }
    if (entity === "shipping_option") {
      const ids: string[] = Array.isArray(filters.id) ? filters.id : [filters.id]
      return { data: SHIPPING_OPTIONS.filter((o) => ids.includes(o.id)) }
    }
    throw new Error(`unexpected entity ${entity}`)
  })
  const execute = jest.fn(async (key: string, fn: () => Promise<unknown>) => {
    const prev = chains.get(key) ?? Promise.resolve()
    let release!: () => void
    const mine = new Promise<void>((r) => (release = r))
    chains.set(key, prev.then(() => mine))
    await prev
    try {
      return await fn()
    } finally {
      release()
    }
  })
  const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() }
  const registry: Record<string, unknown> = {
    query: { graph },
    order: { updateOrders },
    cart: { updateCarts },
    event_bus: { emit: jest.fn(async (e: { name: string; data: unknown }) => void events.push(e)) },
    locking: { execute },
    logger,
  }
  const container = {
    resolve: (key: string) => {
      if (!(key in registry)) throw new Error(`not registered: ${key}`)
      return registry[key] as any
    },
  }
  const alerts = () => events.filter((e) => e.name === "agecheck.alert").map((e) => e.data)
  return { container, db, carts, writes, cartWrites, events, alerts, updateOrders, updateCarts, graph, execute, logger, registry }
}

export const LIVE_INFO: GetIntegrationInfoResponse = {
  livemode: true,
  scopes: ["agecheck:verify"],
  originAllowed: true,
  minimumAge: 21,
  displayName: "Test Store",
  organizationId: "org_1",
}

/** The plugin's dependencies over in-memory stores and a fake client. */
export function fakeDeps(
  client: unknown,
  over: {
    options?: AgeCheckPluginOptions
    info?: Partial<Record<KeyKind, GetIntegrationInfoResponse | null>>
    installedAt?: Date | null
    rows?: CartCheckRow[]
    /** The settings table, shared by deps built for several processes (one per mode) on one database. */
    settings?: Map<string, string>
  } = {}
) {
  const options = resolveOptions({
    startApiKey: LIVE_START,
    fulfillmentApiKey: LIVE_FULFIL,
    returnUrl: "https://shop.example/checkout",
    webhookSecret: "whsec",
    ...over.options,
  })
  const rows = new Map<string, CartCheckRow>((over.rows ?? []).map((r) => [r.id, { ...r }]))
  const settings = over.settings ?? new Map<string, string>()
  let n = 0
  const deps: AgeCheckDeps = {
    options,
    client: () => client as any,
    integrationInfo: async (kind) =>
      over.info && kind in over.info ? (over.info[kind] ?? null) : { ...LIVE_INFO, scopes: kind === "start" ? ["agecheck:verify"] : ["agecheck:clearance", "agecheck:verify"] },
    installedAt: async () => (over.installedAt === undefined ? new Date("2026-01-01T00:00:00Z") : over.installedAt),
    settings: {
      get: async (k) => settings.get(k) ?? null,
      set: async (k, v) => {
        const reserved = reservedSettingError(k)
        if (reserved) throw reserved
        settings.set(k, v)
      },
    },
    // As the module service stores them: settings rows; marks written only by a process in mode off,
    // on_seen rows only by a process in another mode.
    offMarks: {
      find: async (orderId, cartId) => ({
        order: settings.get(OFF_MARK_KEY.order(orderId)),
        cart: cartId ? settings.get(OFF_MARK_KEY.cart(cartId)) : undefined,
        cartSeenOn: cartId ? settings.get(ON_SEEN_KEY.cart(cartId)) : undefined,
      }),
      writeOrder: async (orderId, mark) => {
        if (options.mode !== "off") throw new Error("only a process with mode off records an off mark")
        settings.set(OFF_MARK_KEY.order(orderId), JSON.stringify(mark))
      },
      writeCart: async (cartId, mark) => {
        if (options.mode !== "off") throw new Error("only a process with mode off records an off mark")
        settings.set(OFF_MARK_KEY.cart(cartId), JSON.stringify(mark))
      },
      // A repeat rewrites the row: its time is the cart's last sighting.
      markCartSeenOn: async (cartId, seen) => {
        if (options.mode === "off") throw new Error("a process with mode off never records an on_seen row")
        settings.set(ON_SEEN_KEY.cart(cartId), JSON.stringify(seen))
      },
      // The fake keeps no row times: an on_seen row's own `at` stands in for its updated_at. The
      // cart's off mark goes first, as in the module's store.
      deleteSeenOlderThan: async (before) => {
        let count = 0
        for (const [k, v] of [...settings]) {
          if (!k.startsWith(ON_SEEN_PREFIX) || new Date(JSON.parse(v).at).getTime() >= before.getTime()) continue
          if (k.startsWith(ON_SEEN_KEY.cart(""))) settings.delete(OFF_MARK_KEY.cart(k.slice(ON_SEEN_KEY.cart("").length)))
          settings.delete(k)
          count++
        }
        return count
      },
    },
    untrackedAlerts: {
      has: async (orderId) => settings.has(UNTRACKED_ALERTED_KEY(orderId)),
      record: async (orderId, at) => {
        if (!settings.has(UNTRACKED_ALERTED_KEY(orderId))) settings.set(UNTRACKED_ALERTED_KEY(orderId), at.toISOString())
      },
    },
    cartChecks: {
      find: async (cartId, hash) => [...rows.values()].find((r) => r.cart_id === cartId && r.ship_to_hash === hash) ?? null,
      listForCart: async (cartId) => [...rows.values()].filter((r) => r.cart_id === cartId),
      create: async (row) => {
        const created: CartCheckRow = {
          id: `accc_${++n}`,
          verification_id: null,
          status: "none",
          pass_class: null,
          livemode: null,
          start_count: 0,
          passed_at: null,
          created_at: new Date(),
          ...row,
        } as CartCheckRow
        rows.set(created.id, created)
        return { ...created }
      },
      update: async (id, patch) => {
        const row = rows.get(id)!
        Object.assign(row, patch)
        return { ...row }
      },
      deleteOlderThan: async (before) => {
        let count = 0
        for (const [id, r] of rows) if (new Date(r.created_at ?? 0).getTime() < before.getTime()) (rows.delete(id), count++)
        return count
      },
    },
  }
  return { deps, rows, settings }
}
