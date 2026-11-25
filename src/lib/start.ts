// The pre-payment start and refresh (port of the Woo plugin's Start.php contract, replacing Zavro's
// DOB checkout guard). Start creates one verification per (cart, ship-to) with intended_ship_to,
// document_name_check NONE (owner: no name match before the order exists), the storefront return URL
// and, for the engine's data match, the billing name + address only when that address is US and is
// where the order ships. Never a date of birth, never an email. customer_ref is the Medusa customer
// id, only for a customer the store authenticated. The browser never receives a verification id or a
// key; it gets {v, required, status, hosted_url?, message?, code?}.
import { createHash } from "crypto"
import { clean, isUsAddress, sameResidence, shipToHash, shipToOf, toAgeCheckAddress } from "./address"
import { stampCart } from "./cart-stamp"
import { AgeCheckError, type AgeCheckClient } from "./client"
import type { AgeCheckDeps, CartCheckRow, CartCheckStatus } from "./deps"
import { emitAlert } from "./events"
import { cartSubject, loadCart, type AgeCheckCart } from "./load"
import { cartLockKey, withLock } from "./lock"
import { MESSAGES, refusalMessage, type CheckoutRefusal } from "./messages"
import { hitAll } from "./rate-limit"
import { evaluateRequirement } from "./requirement"
import type { Address, GetIntegrationInfoResponse, Identity, Verification } from "./types"
import { HOSTED_STATUSES } from "./types"
import { verificationVerdict, type Verdict } from "./verdict"

type Container = { resolve: (key: string) => any }

export type StartStatus = "none" | "pending" | "passed" | "failed" | "refused" | "unavailable"

export type StartAnswer = {
  v: 1
  required: boolean
  status: StartStatus
  hosted_url?: string
  message?: string
  code?: string
  /** after-payment mode: nothing to do before payment; the order is held and the shopper emailed. */
  after_payment?: boolean
}

export type StartRequest = {
  container: Container
  deps: AgeCheckDeps
  cartId: string
  action: "start" | "refresh"
  /** req.auth_context.actor_id when the actor is a customer; null for a guest. */
  authCustomerId: string | null
  ip: string
}

const answer = (status: StartStatus, extra: Partial<StartAnswer> = {}): StartAnswer => ({ v: 1, required: true, status, ...extra })

const refused = (code: CheckoutRefusal, minimumAge?: number | null, required = true): StartAnswer =>
  answer("refused", { required, code, message: refusalMessage(code, minimumAge) })

const unavailable = (code = "unavailable", minimumAge?: number | null): StartAnswer =>
  answer("unavailable", { code, message: refusalMessage("unavailable", minimumAge) })

const MAX_NAME = 256

/** The identity for the engine's data match, or undefined (billing incomplete, not US, or not the ship-to). */
export function dataMatchIdentity(cart: Pick<AgeCheckCart, "billing_address">, shipTo: Address): Identity | undefined {
  const billing = cart.billing_address
  if (!billing) return undefined
  const first = clean(billing.first_name)
  const last = clean(billing.last_name)
  const name = `${first} ${last}`
  if (!first || !last || [...name].length > MAX_NAME) return undefined
  const residence = shipToOf(billing)
  if (!residence || !isUsAddress(residence) || !sameResidence(residence, shipTo)) return undefined
  return { name, residentialAddress: residence }
}

/** The customer reference: the Medusa customer id, only when the request is that customer's own. */
export function customerRefFor(cart: Pick<AgeCheckCart, "customer_id">, authCustomerId: string | null): string | undefined {
  return authCustomerId && cart.customer_id && authCustomerId === cart.customer_id ? cart.customer_id : undefined
}

const sha = (s: string) => createHash("sha256").update(s).digest("hex")

/**
 * CreateVerification's idempotency key: per cart, ship-to and counter, plus a fingerprint of the
 * rest of the request, so a changed identity or customer is a new request under a new key (never
 * INVALID_ARGUMENT for a reused key) while a retry of a lost answer replays.
 */
export function createKey(cartId: string, hash: string, n: number, rest: object): string {
  return `cv:${cartId}:${hash.slice(0, 16)}:${n}:${sha(JSON.stringify(rest)).slice(0, 12)}`
}

function rowStatus(verdict: Verdict): CartCheckStatus {
  if (verdict === "passed") return "passed"
  if (verdict === "failed" || verdict === "not_clearing") return "failed"
  return "pending"
}

const isUsOnlyRefusal = (err: unknown) => err instanceof AgeCheckError && err.code === "invalid_argument" && /US addresses only/i.test(err.serverMessage || err.message)

async function getOrNull(client: AgeCheckClient, id: string): Promise<Verification | null> {
  try {
    return await client.getVerification(id)
  } catch (err) {
    if (err instanceof AgeCheckError && err.code === "not_found") return null
    throw err
  }
}

/** The answer's HTTP status: 404 for an unknown cart, else 200 (the body carries the status). */
export type StartResult = { httpStatus: number; body: StartAnswer | { code: string; message: string } }

export async function runStart(req: StartRequest): Promise<StartResult> {
  const { container, deps, cartId, action } = req
  const { options } = deps
  const cart = await loadCart(container, cartId)
  if (!cart) return { httpStatus: 404, body: { code: "not_found", message: "Cart not found." } }
  if (cart.completed_at) return { httpStatus: 200, body: answer("refused", { required: false, code: "completed", message: MESSAGES.completed }) }

  const requirement = evaluateRequirement(await cartSubject(container, cart), options, null)
  if (!requirement.guarded) {
    // A cart that stopped needing a check (pickup chosen) drops a stale stamp.
    await stampCart(container, cart.id, cart.metadata, false)
    const message = requirement.reason === "pickup" ? MESSAGES.pickup : MESSAGES.notRequired
    return { httpStatus: 200, body: answer("none", { required: false, message }) }
  }

  const info = await deps.integrationInfo("start")
  const minimumAge = info?.minimumAge ?? null

  if (!cart.shipping_address || !shipToOf(cart.shipping_address)) {
    const country = toAgeCheckAddress(cart.shipping_address ?? {}).country
    const code: CheckoutRefusal = country && !isUsAddress({ line1: "", city: "", region: "", postalCode: "", country }) ? "non_us" : "no_address"
    return { httpStatus: 200, body: refused(code, minimumAge) }
  }
  const shipTo = shipToOf(cart.shipping_address)!
  if (!isUsAddress(shipTo)) return { httpStatus: 200, body: refused("non_us", minimumAge) }

  if (options.mode === "after-payment") {
    await stampCart(container, cart.id, cart.metadata, true)
    return { httpStatus: 200, body: answer("none", { required: false, after_payment: true, message: MESSAGES.afterPayment }) }
  }

  const limits = options.rateLimits
  const checks: Array<[string, number]> =
    action === "start"
      ? [
          [`start:cart:${cart.id}`, limits.startPerCart],
          [`start:ip:${req.ip}`, limits.startPerIp],
          ["start:store", limits.startPerStore],
        ]
      : [
          [`refresh:cart:${cart.id}`, limits.refreshPerCart],
          [`refresh:ip:${req.ip}`, limits.refreshPerIp],
        ]
  const rate = await hitAll(container, checks)
  if (rate === "unavailable") return { httpStatus: 200, body: unavailable("unavailable", minimumAge) }
  if (rate === "limited") return { httpStatus: 200, body: answer("unavailable", { code: "rate_limited", message: MESSAGES.rateLimited }) }

  const client = deps.client("start")
  if (!client || !info) return { httpStatus: 200, body: unavailable("unavailable", minimumAge) }
  if (!info.livemode && !options.allowTestKey) {
    await emitAlert(container, {
      reason: "test_mode_checkout",
      level: "error",
      message: "the start API key is a test key and allowTestKey is off: every guarded checkout is refused until a live key is configured",
    })
    return { httpStatus: 200, body: unavailable("test_mode", minimumAge) }
  }

  const hash = shipToHash(cart.id, shipTo)
  try {
    const body = await withLock(container, cartLockKey(cart.id), 10, async () => {
      await stampCart(container, cart.id, cart.metadata, true)
      const row = await deps.cartChecks.find(cart.id, hash)
      return action === "start"
        ? start(req, cart, client, info, shipTo, hash, row)
        : refresh(req, cart, client, info, hash, row)
    })
    return { httpStatus: 200, body }
  } catch (err) {
    if (isUsOnlyRefusal(err)) return { httpStatus: 200, body: refused("non_us", minimumAge) }
    const code = err instanceof AgeCheckError ? err.code : "error"
    container.resolve("logger")?.warn?.(`agecheck ${action} for cart ${cart.id} failed: ${code}`)
    return { httpStatus: 200, body: unavailable("unavailable", minimumAge) }
  }
}

async function start(
  req: StartRequest,
  cart: AgeCheckCart,
  client: AgeCheckClient,
  info: GetIntegrationInfoResponse,
  shipTo: Address,
  hash: string,
  row: CartCheckRow | null
): Promise<StartAnswer> {
  const { deps } = req
  const identity = dataMatchIdentity(cart, shipTo)
  const customerRef = customerRefFor(cart, req.authCustomerId)
  const rest = {
    intendedShipTo: shipTo,
    documentNameCheck: "DOCUMENT_NAME_CHECK_NONE" as const,
    returnUrl: deps.options.returnUrl,
    ...(identity ? { identity } : {}),
    ...(customerRef ? { customerRef } : {}),
  }
  const create = (n: number) => client.createVerification({ idempotencyKey: createKey(cart.id, hash, n, rest), ...rest })

  let n = row?.start_count ?? 0
  let v: Verification | null = null
  if (row?.verification_id && row.status !== "failed") {
    v = await getOrNull(client, row.verification_id)
    if (v && (v.orderExternalId || ["failed", "not_clearing"].includes(verificationVerdict(v, info, deps.options.allowTestKey)))) {
      v = null // Bound to an order since, or failed: this checkout needs a new verification.
    } else if (v && v.status === "VERIFICATION_STATUS_CREATED") {
      v = await create(n) // CREATED stopped before its policy step; replaying its key resumes it.
    }
  }
  if (!v) {
    n = row ? row.start_count + 1 : 0
    v = await create(n)
    if (v.orderExternalId) {
      n += 1 // The key replayed a verification an order took since: take the next one.
      v = await create(n)
    }
  }
  if (!v.id.startsWith("acv_") || v.orderExternalId) throw new AgeCheckError("internal", "agecheck start got an unusable verification")
  return conclude(req, cart, client, info, v, hash, row, n, true)
}

async function refresh(
  req: StartRequest,
  cart: AgeCheckCart,
  client: AgeCheckClient,
  info: GetIntegrationInfoResponse,
  hash: string,
  row: CartCheckRow | null
): Promise<StartAnswer> {
  if (!row?.verification_id) {
    const others = await req.deps.cartChecks.listForCart(cart.id)
    if (others.some((r) => r.verification_id)) return answer("none", { code: "ship_to_changed", message: refusalMessage("ship_to_changed", info.minimumAge) })
    return answer("none")
  }
  const v = await getOrNull(client, row.verification_id)
  if (!v || v.orderExternalId) {
    await req.deps.cartChecks.update(row.id, { verification_id: null, status: "none" })
    return answer("none")
  }
  return conclude(req, cart, client, info, v, hash, row, row.start_count, false)
}

async function conclude(
  req: StartRequest,
  cart: AgeCheckCart,
  client: AgeCheckClient,
  info: GetIntegrationInfoResponse,
  v: Verification,
  hash: string,
  row: CartCheckRow | null,
  n: number,
  withLink: boolean
): Promise<StartAnswer> {
  const { deps, container } = req
  const verdict = verificationVerdict(v, info, deps.options.allowTestKey)
  const status = rowStatus(verdict)
  const patch = {
    verification_id: v.id,
    status,
    pass_class: v.passClass ?? null,
    livemode: v.livemode === true,
    start_count: n,
    passed_at: status === "passed" ? (row?.passed_at ?? (v.decidedAt ? new Date(v.decidedAt) : new Date())) : null,
  }
  if (row) await deps.cartChecks.update(row.id, patch)
  else await deps.cartChecks.create({ cart_id: cart.id, ship_to_hash: hash, ...patch })

  switch (verdict) {
    case "passed":
      return answer("passed")
    case "failed":
    case "not_clearing":
      return answer("failed", { code: "failed", message: refusalMessage("failed", info.minimumAge) })
    case "mode_unknown":
    case "mode_mismatch":
    case "test_mode":
      return unavailable(verdict === "test_mode" ? "test_mode" : "unavailable", info.minimumAge)
  }
  if (!withLink) return answer("pending")
  if (!HOSTED_STATUSES.has(v.status)) return answer("pending", { message: MESSAGES.processing })
  let url = ""
  let code = ""
  try {
    url = (await client.createHostedSession(v.id, deps.options.returnUrl)).hostedUrl
  } catch (err) {
    code = err instanceof AgeCheckError ? err.code : "unknown"
  }
  if (!url) url = v.hostedUrl ?? ""
  if (!url) {
    await emitAlert(container, {
      reason: "hosted_session_failed",
      level: "error",
      verification_id: v.id,
      code: code || "internal",
      message: "CreateHostedSession gave no link (check that returnUrl's origin is an AgeCheck allowed origin)",
    })
    return unavailable("unavailable", info.minimumAge)
  }
  return answer("pending", { hosted_url: url })
}
