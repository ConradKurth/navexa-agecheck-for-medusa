// The age decision of completeCartWorkflow's validate hook. It runs before the order is created and
// before payment is authorized, on the route path and on the payment-webhook path alike
// (processPaymentWorkflow -> completeCartAfterPaymentStep runs complete-cart in-process, skipping
// HTTP middleware). A hook takes exactly one handler, so the plugin never registers it itself: a
// host without its own validate hook imports "@navexa/agecheck-medusa/hooks/complete-cart"; a host
// with one calls agecheckValidateCompleteCart from it.
import { MedusaError } from "@medusajs/framework/utils"
import { isUsAddress, shipToHash, shipToOf } from "./address"
import { AgeCheckError } from "./client"
import { agecheckDeps, type AgeCheckDeps } from "./deps"
import { agecheckLogger, emitAlert } from "./events"
import { allPickup, type AgeCheckCart } from "./load"
import { refusalMessage, type CheckoutRefusal } from "./messages"
import { markCheckoutPlacedWhileOff, recordCartSeenOn } from "./off-marks"
import { evaluateRequirement, matchesExemptMetadata } from "./requirement"
import { AGECHECK_METADATA_PREFIX, AGECHECK_STATUS_KEY, type Verification } from "./types"
import { passIsFresh, verificationVerdict } from "./verdict"

type Container = { resolve: (key: string) => any }

/** The hook's cart snapshot: the fields this check reads (completeCartFields carries them all). */
export type ValidateCart = AgeCheckCart & { completed_at?: string | Date | null }

export type AgeCheckValidateInput = { input?: { id?: string } | unknown; cart: ValidateCart | Record<string, any> }

export class AgeCheckRefusedError extends MedusaError {
  constructor(
    readonly reason: CheckoutRefusal,
    message: string
  ) {
    super(MedusaError.Types.NOT_ALLOWED, message)
    this.name = "AgeCheckRefusedError"
  }
}

/** Whether the snapshot carries an agecheck_* key the plugin never puts on a cart. */
export function forgedCartKeys(metadata: Record<string, unknown> | null | undefined): string[] {
  return Object.entries(metadata ?? {})
    .filter(([k, v]) => k.startsWith(AGECHECK_METADATA_PREFIX) && !(k === AGECHECK_STATUS_KEY && v === "held"))
    .map(([k]) => k)
}

export type ValidateDecision = { ok: true } | { ok: false; reason: CheckoutRefusal; alert?: "test_mode_checkout" }

/**
 * The decision, given the snapshot, the plugin's state and a GetVerification. Exported for tests;
 * agecheckValidateCompleteCart wires it to the container.
 */
export async function decideCheckout(args: {
  cart: ValidateCart
  deps: AgeCheckDeps
  allPickup: boolean
  now?: Date
}): Promise<ValidateDecision> {
  const { cart, deps } = args
  const { options } = deps
  const metadata = cart.metadata ?? {}
  // The cart carries only the plugin's own stamp; anything else under agecheck_ is forged (the order
  // inherits cart metadata, so a forged agecheck_status "cleared" would ship it).
  if (forgedCartKeys(metadata).length) return { ok: false, reason: "unverified" }
  // A cart claiming an exemptMetadata key (source=navexa, ...) is forged: only cartless orders carry them.
  if (options.exemptMetadata.length && matchesExemptMetadata(metadata, options.exemptMetadata)) return { ok: false, reason: "unverified" }
  const requirement = evaluateRequirement({ kind: "cart", metadata, sales_channel_id: cart.sales_channel_id, allPickup: args.allPickup }, options, null)
  if (!requirement.guarded) return { ok: true }

  const shipTo = shipToOf(cart.shipping_address)
  if (!shipTo) return { ok: false, reason: "no_address" }
  if (!isUsAddress(shipTo)) return { ok: false, reason: "non_us" }
  // After-payment: the order is held and verified once placed; nothing to check before payment.
  if (options.mode === "after-payment") return { ok: true }

  if (metadata[AGECHECK_STATUS_KEY] !== "held") return { ok: false, reason: "unverified" }
  const row = await deps.cartChecks.find(cart.id, shipToHash(cart.id, shipTo))
  if (!row?.verification_id) {
    const others = await deps.cartChecks.listForCart(cart.id)
    return { ok: false, reason: others.some((r) => r.verification_id) ? "ship_to_changed" : "unverified" }
  }
  const client = deps.client("fulfillment")
  const info = await deps.integrationInfo("fulfillment")
  if (!client || !info) return { ok: false, reason: "unavailable" }
  let v: Verification
  try {
    v = await client.getVerification(row.verification_id)
  } catch (err) {
    if (err instanceof AgeCheckError && err.code === "not_found") return { ok: false, reason: "unverified" }
    return { ok: false, reason: "unavailable" }
  }
  if (v.orderExternalId) return { ok: false, reason: "unverified" }
  switch (verificationVerdict(v, info, options.allowTestKey)) {
    case "passed":
      return passIsFresh(v, row.passed_at, args.now) ? { ok: true } : { ok: false, reason: "unverified" }
    case "failed":
    case "not_clearing":
      return { ok: false, reason: "failed" }
    case "pending":
      return { ok: false, reason: "incomplete" }
    case "test_mode":
      return { ok: false, reason: "test_mode", alert: "test_mode_checkout" }
    default:
      return { ok: false, reason: "unavailable" }
  }
}

/**
 * The validate hook handler, with the hook's exact signature: throws MedusaError NOT_ALLOWED to
 * refuse the cart. Any lookup error refuses (never fails open). It also keeps the cart's off mark
 * (off-marks.ts): in mode "off" an admitted completion marks the cart, so the order it creates is
 * not held when the mode comes back on; in any other mode it first records that a process with
 * checks on saw the cart (before it decides, whatever it decides), so no off mark on that cart
 * ever exempts an order.
 *
 *   // src/workflows/hooks/complete-cart.ts in a host that has its own validate hook
 *   completeCartWorkflow.hooks.validate(async ({ input, cart }, { container }) => {
 *     await agecheckValidateCompleteCart({ input, cart }, { container })
 *     // ...the host's own checks
 *   })
 */
export async function agecheckValidateCompleteCart({ cart }: AgeCheckValidateInput, { container }: { container: Container }): Promise<void> {
  const snapshot = cart as ValidateCart
  // A repeat completion of a cart that already has its order (a payment webhook after the
  // storefront completed it) is core's to answer: the order exists, the check ran.
  if (snapshot.completed_at) return
  let deps: AgeCheckDeps
  try {
    deps = agecheckDeps(container)
  } catch {
    throw new AgeCheckRefusedError("unavailable", refusalMessage("unavailable"))
  }
  try {
    await recordCartSeenOn(deps, snapshot.id)
  } catch {
    throw new AgeCheckRefusedError("unavailable", refusalMessage("unavailable"))
  }
  let decision: ValidateDecision
  try {
    decision = await decideCheckout({ cart: snapshot, deps, allPickup: await allPickup(container, snapshot.shipping_methods) })
  } catch {
    decision = { ok: false, reason: "unavailable" }
  }
  if (decision.ok) {
    await markCheckoutPlacedWhileOff(deps, snapshot.id, agecheckLogger(container))
    return
  }
  if (decision.alert) {
    await emitAlert(container, {
      reason: decision.alert,
      level: "error",
      message: "a test-mode verification reached checkout and allowTestKey is off: configure live AgeCheck keys",
    })
  }
  let minimumAge: number | null = null
  try {
    minimumAge = (await deps.integrationInfo("start"))?.minimumAge ?? null
  } catch {
    minimumAge = null
  }
  throw new AgeCheckRefusedError(decision.reason, refusalMessage(decision.reason, minimumAge))
}
