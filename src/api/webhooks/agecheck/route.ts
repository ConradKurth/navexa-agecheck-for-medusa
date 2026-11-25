import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { agecheckDeps } from "../../../lib/deps"
import { markHoldStale, releaseIfCleared } from "../../../lib/release"
import { LAST_WEBHOOK_SETTING } from "../../../lib/status"
import {
  AGECHECK_EVENT_ID_HEADER,
  AGECHECK_SIGNATURE_V2_HEADER,
  AGECHECK_TIMESTAMP_HEADER,
  AGECHECK_WEBHOOK_TOLERANCE_SECONDS,
  agecheckSignatureProblem,
  agecheckWebhookDedupeKey,
  classifyAgecheckWebhook,
} from "../../../lib/webhook"

// The event id header is unsigned: it only labels logs, so it is cut to a safe token first.
function eventLabel(value: unknown): string {
  const raw = Array.isArray(value) ? value[0] : value
  const id = typeof raw === "string" ? raw.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 64) : ""
  return `webhook:${id || "?"}`
}

// A replay inside the timestamp window: a handled delivery's signed id is remembered past it. Handling
// is idempotent per event anyway (a run re-asks under the order lock, a cleared order only re-emits),
// so this only spares AgeCheck a GetClearance per replay.
const SEEN_TTL_SECONDS = 2 * AGECHECK_WEBHOOK_TOLERANCE_SECONDS
const SEEN_TIMEOUT_MS = 500
type SeenCache = { get: (key: string) => Promise<unknown>; set: (key: string, value: unknown, ttl?: number) => Promise<void> }

function bounded<T>(p: Promise<T>, ms: number): Promise<T> {
  return Promise.race([p, new Promise<T>((_, reject) => setTimeout(() => reject(new Error("timeout")), ms).unref?.())])
}

function seenCache(scope: MedusaRequest["scope"]): SeenCache | null {
  try {
    return scope.resolve(Modules.CACHE) as SeenCache
  } catch {
    return null
  }
}

async function wasSeen(cache: SeenCache, key: string): Promise<boolean> {
  try {
    return (await bounded(cache.get(key), SEEN_TIMEOUT_MS)) != null
  } catch {
    return false
  }
}

async function remember(cache: SeenCache, key: string): Promise<void> {
  try {
    await bounded(cache.set(key, 1, SEEN_TTL_SECONDS), SEEN_TIMEOUT_MS)
  } catch {
    // Unremembered: a replay is handled again, harmlessly.
  }
}

// POST /webhooks/agecheck — AgeCheck verification events re-drive the order's hold. Auth: HMAC signature
// (X-Webhook-Signature-V2 over timestamp + raw body, 300 s window). A non-2xx makes AgeCheck redeliver.
export async function POST(req: MedusaRequest, res: MedusaResponse): Promise<void> {
  const logger = req.scope.resolve(ContainerRegistrationKeys.LOGGER)
  const deps = agecheckDeps(req.scope)
  const secret = deps.options.webhookSecret
  if (!secret) {
    res.status(503).json({ error: "webhook not configured" })
    return
  }
  const rawBody = (req as { rawBody?: Buffer | string }).rawBody
  if (!rawBody) {
    logger.error("agecheck webhook: raw body unavailable (preserveRawBody not applied)")
    res.status(400).json({ error: "raw body required" })
    return
  }
  const problem = agecheckSignatureProblem(rawBody, req.headers[AGECHECK_TIMESTAMP_HEADER], req.headers[AGECHECK_SIGNATURE_V2_HEADER], secret)
  if (problem) {
    logger.warn(`agecheck webhook: signature verification failed (${problem}) ${eventLabel(req.headers[AGECHECK_EVENT_ID_HEADER])}`)
    res.status(401).json({ error: "invalid signature" })
    return
  }
  let body: unknown
  try {
    body = JSON.parse(Buffer.isBuffer(rawBody) ? rawBody.toString("utf8") : rawBody)
  } catch {
    res.status(400).json({ error: "invalid json" })
    return
  }
  try {
    await deps.settings.set(LAST_WEBHOOK_SETTING, new Date().toISOString())
  } catch {
    // Only the status page reads it.
  }
  const action = classifyAgecheckWebhook(body)
  // Mode does not gate the handlers: an order that carries agecheck_status stays guarded, and any
  // other order is skipped by the run (still a 200).
  if (action.kind === "ignore") {
    res.status(200).json({ received: true })
    return
  }
  const trigger = eventLabel(req.headers[AGECHECK_EVENT_ID_HEADER])
  const seenKey = agecheckWebhookDedupeKey(body)
  const cache = seenKey ? seenCache(req.scope) : null
  if (cache && seenKey && (await wasSeen(cache, seenKey))) {
    logger.info(`agecheck webhook: ${action.kind} for order ${action.orderId} already handled (${trigger})`)
    res.status(200).json({ received: true })
    return
  }
  const opts = { deps, verificationId: action.verificationId }
  try {
    // A pass and a failure both re-ask GetClearance: its answer carries livemode, which decides
    // whether a denial may cancel the order (never on a test-mode answer).
    if (action.kind === "release" || action.kind === "deny") await releaseIfCleared(req.scope, action.orderId, trigger, opts)
    else await markHoldStale(req.scope, action.orderId, trigger, { ...opts, pendingHours: action.pendingHours })
  } catch (err: any) {
    // AgeCheck unreachable or the order busy past the lock wait: AgeCheck re-delivers on a non-2xx.
    logger.warn(`agecheck webhook: ${action.kind} for order ${action.orderId} failed (${trigger}): ${err?.code ?? err?.name ?? "error"}`)
    res.status(503).json({ error: "retry later" })
    return
  }
  if (cache && seenKey) await remember(cache, seenKey)
  res.status(200).json({ received: true })
}
