// Ported unchanged from Zavro lib/agecheck/webhook.ts (backend main 8037201).
// AgeCheck's webhook contract (tax webhookoutbox + webhookdelivery + agecheck domain/webhook.go):
// X-Webhook-Signature-V2 is the lowercase hex HMAC-SHA256 of X-Webhook-Timestamp (unix seconds,
// set per attempt), "." and the exact body, keyed with the endpoint secret as text. Only V2 is
// checked: tax's one delivery sender signs every attempt with both (V2 since tax v0.0.138), and the
// older body-only X-Webhook-Signature signs no time, so a captured delivery would verify forever.
// X-Webhook-Event-Id (unsigned) is the delivery id. A transition names its type in `state`; the hold
// alert names it in `event`. Bodies carry ids only, never identity. Engine floor: tax v0.0.138 for
// V2 here, v0.0.151 for the livemode field the gate and release require in production (config.ts).
import { createHmac, timingSafeEqual } from "crypto"

export const AGECHECK_SIGNATURE_V2_HEADER = "x-webhook-signature-v2"
export const AGECHECK_TIMESTAMP_HEADER = "x-webhook-timestamp"
export const AGECHECK_EVENT_ID_HEADER = "x-webhook-event-id"
/** How far X-Webhook-Timestamp may be from this clock, either way (tax's documented window). */
export const AGECHECK_WEBHOOK_TOLERANCE_SECONDS = 300
const HOLD_STALE_EVENT = "verification.hold_stale"

export function agecheckSignatureV2(timestamp: string, body: Buffer | string, secret: string): string {
  return createHmac("sha256", secret).update(`${timestamp}.`).update(body).digest("hex")
}

/** Why a delivery's signature was refused, or null when it verifies and its timestamp is fresh. */
export type AgecheckSignatureProblem = "unsigned" | "stale" | "mismatch"

export function agecheckSignatureProblem(
  body: Buffer | string,
  timestamp: unknown,
  signature: unknown,
  secret: string,
  nowMs: number = Date.now()
): AgecheckSignatureProblem | null {
  if (!secret || typeof timestamp !== "string" || typeof signature !== "string" || !signature) return "unsigned"
  if (!/^\d{1,12}$/.test(timestamp)) return "unsigned"
  if (Math.abs(nowMs / 1000 - Number(timestamp)) > AGECHECK_WEBHOOK_TOLERANCE_SECONDS) return "stale"
  // Signed over the header exactly as sent, so a re-dated replay fails here.
  const expected = Buffer.from(agecheckSignatureV2(timestamp, body, secret))
  const provided = Buffer.from(signature.trim().toLowerCase())
  return provided.length === expected.length && timingSafeEqual(provided, expected) ? null : "mismatch"
}

type AgecheckWebhookAction =
  | { kind: "release"; orderId: string; verificationId: string }
  | { kind: "deny"; orderId: string; verificationId: string }
  | { kind: "hold_stale"; orderId: string; verificationId: string; pendingHours?: number }
  | { kind: "ignore"; why: string }

const str = (v: unknown): string => (typeof v === "string" ? v : "")

/** What a verified delivery asks of the order it names; anything else is a 200 no-op. */
export function classifyAgecheckWebhook(body: unknown): AgecheckWebhookAction {
  if (!body || typeof body !== "object") return { kind: "ignore", why: "not_an_object" }
  const b = body as Record<string, unknown>
  const orderId = str(b.order_external_id)
  const verificationId = str(b.verification_id)
  if (b.event !== undefined) {
    if (b.event !== HOLD_STALE_EVENT) return { kind: "ignore", why: "unknown_event" }
    if (!orderId || !verificationId) return { kind: "ignore", why: "no_order" }
    const hours = typeof b.pending_hours === "number" ? b.pending_hours : undefined
    return { kind: "hold_stale", orderId, verificationId, pendingHours: hours }
  }
  if (b.state !== "passed" && b.state !== "failed") return { kind: "ignore", why: "state_not_final" }
  // A verification that passes before AttachOrder has no order yet; the subscriber or sweep clears it.
  if (!orderId || !verificationId) return { kind: "ignore", why: "no_order" }
  return { kind: b.state === "passed" ? "release" : "deny", orderId, verificationId }
}

/**
 * The signed id a handled delivery is remembered by: a transition's event_id (the same on every
 * retry), or the verification for the hold alert (tax sends one per verification). null when the
 * body names neither. The X-Webhook-Event-Id header is unsigned, so it is never the key.
 */
export function agecheckWebhookDedupeKey(body: unknown): string | null {
  if (!body || typeof body !== "object") return null
  const b = body as Record<string, unknown>
  const safe = (v: unknown) => str(v).replace(/[^A-Za-z0-9_-]/g, "").slice(0, 96)
  const id = b.event === HOLD_STALE_EVENT ? safe(b.verification_id) && `hold_stale:${safe(b.verification_id)}` : safe(b.event_id)
  return id ? `agecheck:webhook:${id}` : null
}
