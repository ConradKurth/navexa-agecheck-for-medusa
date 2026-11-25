// AgeCheck client: Connect unary JSON over fetch (POST <url>/agecheck.v1.VerificationService/<Rpc>).
// Port of Zavro's lib/agecheck/client.ts plus GetIntegrationInfo, SendVerificationLink,
// RevokeVerificationLinks, PeekClearance and ListVerifications. Transient failures retry with the
// same body, so a mutating RPC replays under its idempotency key instead of running twice. Errors
// never carry the request: it may hold the shopper's identity.
import { withRetry, type WithRetryOptions } from "./retry"
import type {
  AttachOrderRequest,
  ClearanceDecision,
  ConnectCode,
  CreateHostedSessionResponse,
  CreateVerificationRequest,
  GetClearanceRequest,
  GetClearanceResponse,
  GetIntegrationInfoResponse,
  PeekClearanceResponse,
  SendVerificationLinkRequest,
  SendVerificationLinkResponse,
  Verification,
} from "./types"

export const AGECHECK_SERVICE = "agecheck.v1.VerificationService"
export const AGECHECK_TIMEOUT_MS = 5000

const CONNECT_CODES = new Set<ConnectCode>([
  "canceled",
  "unknown",
  "invalid_argument",
  "deadline_exceeded",
  "not_found",
  "already_exists",
  "permission_denied",
  "resource_exhausted",
  "failed_precondition",
  "aborted",
  "out_of_range",
  "unimplemented",
  "internal",
  "unavailable",
  "data_loss",
  "unauthenticated",
])

/** ABORTED is "the same key is still in flight": a retry replays the first answer. */
const RETRYABLE_CODES = new Set<ConnectCode>(["unavailable", "aborted", "resource_exhausted"])

/** What AgeCheck answered (or the transport failed with), after retries. */
export class AgeCheckError extends Error {
  constructor(
    readonly code: ConnectCode,
    message: string,
    readonly httpStatus?: number,
    /** The RPC that failed (GetClearance, ...); unset for an error raised outside the client. */
    readonly rpc?: string,
    /** The engine's own message text (never logged with request data; read for sentinels). */
    readonly serverMessage: string = ""
  ) {
    super(message)
    this.name = "AgeCheckError"
  }
}

/** Connect's HTTP-to-code mapping for an answer without a Connect error body (a proxy's 502, connect-go's plain 404). */
function codeFromHttpStatus(status: number): ConnectCode {
  switch (status) {
    case 400:
      return "internal"
    case 401:
      return "unauthenticated"
    case 403:
      return "permission_denied"
    case 404:
      return "unimplemented"
    case 429:
    case 502:
    case 503:
    case 504:
      return "unavailable"
    default:
      return "unknown"
  }
}

function transportError(err: unknown, rpc?: string): AgeCheckError {
  const name = (err as { name?: string } | null)?.name
  if (name === "TimeoutError" || name === "AbortError") {
    return new AgeCheckError("deadline_exceeded", "agecheck request timed out", undefined, rpc)
  }
  const message = err instanceof Error ? err.message : String(err)
  return new AgeCheckError("unavailable", `agecheck request failed: ${message}`, undefined, rpc)
}

function asAgeCheckError(err: unknown, rpc: string): AgeCheckError {
  return err instanceof AgeCheckError ? err : transportError(err, rpc)
}

function normalizeVerification(v: Partial<Verification> | undefined): Verification {
  return { ...v, id: v?.id ?? "", status: v?.status ?? "VERIFICATION_STATUS_UNSPECIFIED" }
}

export type AgeCheckClientOptions = {
  baseUrl: string
  apiKey: string
  fetch?: typeof fetch
  timeoutMs?: number
  retry?: WithRetryOptions
  userAgent?: string
}

export type AgeCheckClient = ReturnType<typeof createAgeCheckClient>

export function createAgeCheckClient(opts: AgeCheckClientOptions) {
  const baseUrl = opts.baseUrl.replace(/\/+$/, "")
  const timeoutMs = opts.timeoutMs ?? AGECHECK_TIMEOUT_MS
  const fetchImpl = opts.fetch ?? ((...args: Parameters<typeof fetch>) => fetch(...args))

  async function once<Res>(rpc: string, body: string): Promise<Res> {
    let res: Response
    let text: string
    try {
      res = await fetchImpl(`${baseUrl}/${AGECHECK_SERVICE}/${rpc}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Connect-Protocol-Version": "1",
          "Connect-Timeout-Ms": String(timeoutMs),
          Authorization: `Bearer ${opts.apiKey}`,
          ...(opts.userAgent ? { "User-Agent": opts.userAgent } : {}),
        },
        body,
        signal: AbortSignal.timeout(timeoutMs),
      })
      text = await res.text()
    } catch (err) {
      throw transportError(err, rpc)
    }
    let parsed: any
    try {
      parsed = text ? JSON.parse(text) : {}
    } catch {
      parsed = undefined
    }
    if (res.ok) {
      if (parsed === undefined) throw new AgeCheckError("internal", `agecheck ${rpc}: unreadable response`, res.status, rpc)
      return parsed as Res
    }
    const code: ConnectCode = CONNECT_CODES.has(parsed?.code) ? parsed.code : codeFromHttpStatus(res.status)
    const serverMessage = typeof parsed?.message === "string" ? parsed.message : ""
    throw new AgeCheckError(code, `agecheck ${rpc}: ${serverMessage || `HTTP ${res.status}`}`, res.status, rpc, serverMessage)
  }

  async function call<Res>(rpc: string, request: object): Promise<Res> {
    const body = JSON.stringify(request)
    let lastError: AgeCheckError | undefined
    const result = await withRetry<Res>(async () => {
      try {
        return { ok: true, value: await once<Res>(rpc, body) }
      } catch (err) {
        lastError = asAgeCheckError(err, rpc)
        return { ok: false, retryable: RETRYABLE_CODES.has(lastError.code), status: lastError.httpStatus, error: lastError.code }
      }
    }, opts.retry)
    if (result.ok) return result.value
    throw lastError ?? new AgeCheckError("unknown", `agecheck ${rpc} failed`, undefined, rpc)
  }

  return {
    /** Stores the identity (when any) and runs the pass policy's first step before answering. */
    async createVerification(req: CreateVerificationRequest): Promise<Verification> {
      const res = await call<{ verification?: Partial<Verification> }>("CreateVerification", req)
      return normalizeVerification(res.verification)
    },
    async getVerification(id: string): Promise<Verification> {
      const res = await call<{ verification?: Partial<Verification> }>("GetVerification", { id })
      return normalizeVerification(res.verification)
    },
    /** The verification bound to an order (newest first, at most one is bound), or null. */
    async findByOrder(orderExternalId: string): Promise<Verification | null> {
      const res = await call<{ verifications?: Array<{ verification?: Partial<Verification> }> }>("ListVerifications", {
        orderExternalId,
        pageSize: 1,
      })
      const first = res.verifications?.[0]?.verification
      return first ? normalizeVerification(first) : null
    },
    /** Binds an order and its ship-to to a verification that has none yet. */
    async attachOrder(req: AttachOrderRequest): Promise<Verification> {
      const res = await call<{ verification?: Partial<Verification> }>("AttachOrder", req)
      return normalizeVerification(res.verification)
    },
    async getClearance(req: GetClearanceRequest): Promise<GetClearanceResponse> {
      const res = await call<Partial<GetClearanceResponse>>("GetClearance", req)
      return { ...res, decision: (res.decision ?? "CLEARANCE_DECISION_UNSPECIFIED") as ClearanceDecision }
    },
    /** Reads where an order's clearance stands without taking it: never a ship signal. */
    async peekClearance(orderExternalId: string, shipTo: GetClearanceRequest["shipTo"]): Promise<PeekClearanceResponse> {
      const res = await call<Partial<PeekClearanceResponse>>("PeekClearance", { orderExternalId, shipTo })
      return { ...res, decision: (res.decision ?? "CLEARANCE_DECISION_UNSPECIFIED") as ClearanceDecision }
    },
    /** Tells AgeCheck the order shipped; the answer is empty. */
    async reportShipment(orderExternalId: string, shippedAt: Date): Promise<void> {
      await call<Record<string, never>>("ReportShipment", { orderExternalId, shippedAt: shippedAt.toISOString() })
    },
    /** Side-effect free: takes no idempotency key, and each call mints a new link. */
    async createHostedSession(verificationId: string, returnUrl?: string): Promise<CreateHostedSessionResponse> {
      const res = await call<Partial<CreateHostedSessionResponse>>("CreateHostedSession", {
        verificationId,
        ...(returnUrl ? { returnUrl } : {}),
      })
      return { ...res, hostedUrl: res.hostedUrl ?? "" }
    },
    /** Emails the shopper a link (order-bound verifications with the ID name check only). */
    async sendVerificationLink(req: SendVerificationLinkRequest): Promise<SendVerificationLinkResponse> {
      return call<SendVerificationLinkResponse>("SendVerificationLink", req)
    },
    async revokeVerificationLinks(idempotencyKey: string, verificationId: string): Promise<number> {
      const res = await call<{ revokedCount?: number }>("RevokeVerificationLinks", { idempotencyKey, verificationId })
      return Math.max(0, Number(res.revokedCount ?? 0) || 0)
    },
    /** The key's mode, scopes and organization; with `origin`, whether it is an allowed origin. */
    async getIntegrationInfo(origin?: string): Promise<GetIntegrationInfoResponse> {
      const res = await call<Partial<GetIntegrationInfoResponse>>("GetIntegrationInfo", origin ? { origin } : {})
      return {
        livemode: res.livemode === true,
        scopes: Array.isArray(res.scopes) ? res.scopes.filter((s) => typeof s === "string") : [],
        originAllowed: res.originAllowed === true,
        minimumAge: typeof res.minimumAge === "number" && res.minimumAge > 0 ? res.minimumAge : 21,
        displayName: typeof res.displayName === "string" ? res.displayName : "",
        organizationId: typeof res.organizationId === "string" ? res.organizationId : "",
      }
    },
  }
}
