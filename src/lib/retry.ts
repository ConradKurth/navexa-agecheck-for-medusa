// Bounded retry with exponential backoff (inlined from Zavro's lib/retry.ts). The attempt never
// throws: it reports `{ ok: false, retryable }`, so the helper stays transport-agnostic.

export type AttemptResult<T> = { ok: true; value: T } | { ok: false; retryable: boolean; status?: number; error?: string }

export type WithRetryOptions = {
  /** Total attempts before giving up (default 3). */
  maxAttempts?: number
  /** Base backoff in ms; doubles per retry (default 250). */
  baseDelayMs?: number
  /** Injectable delay so tests don't wait on real backoff. */
  sleep?: (ms: number) => Promise<void>
}

export type WithRetryResult<T> = { ok: true; value: T; attempts: number } | { ok: false; attempts: number; status?: number; error?: string }

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

export async function withRetry<T>(
  attempt: (attemptNumber: number) => Promise<AttemptResult<T>>,
  opts: WithRetryOptions = {}
): Promise<WithRetryResult<T>> {
  const maxAttempts = Math.max(1, opts.maxAttempts ?? 3)
  const baseDelayMs = opts.baseDelayMs ?? 250
  const sleep = opts.sleep ?? defaultSleep
  let last: { status?: number; error?: string } = {}
  for (let i = 1; i <= maxAttempts; i++) {
    const result = await attempt(i)
    if (result.ok) return { ok: true, value: result.value, attempts: i }
    last = { status: result.status, error: result.error }
    if (!result.retryable || i === maxAttempts) return { ok: false, attempts: i, ...last }
    await sleep(baseDelayMs * 2 ** (i - 1))
  }
  return { ok: false, attempts: maxAttempts, ...last }
}
