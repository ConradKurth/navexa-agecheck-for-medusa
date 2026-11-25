// What a Verification allows at checkout (port of Woo Gate::verdict and Zavro verificationVerdict).
import type { GetIntegrationInfoResponse, Verification } from "./types"
import { NON_CLEARING_PASS_CLASSES } from "./types"

export type Verdict =
  /** PASSED, a clearing pass class, livemode matching the key, and a live key or allowTestKey. */
  | "passed"
  | "failed"
  | "pending"
  /** Passed in a class that never clears (DB_UNATTESTED). */
  | "not_clearing"
  /** The key's mode could not be read: fail closed. */
  | "mode_unknown"
  /** A test verification under a live key, or the reverse. */
  | "mode_mismatch"
  /** A test key while allowTestKey is off. */
  | "test_mode"

export function verificationVerdict(
  v: Pick<Verification, "status" | "passClass" | "livemode">,
  info: Pick<GetIntegrationInfoResponse, "livemode"> | null,
  allowTestKey: boolean
): Verdict {
  if (v.status === "VERIFICATION_STATUS_FAILED") return "failed"
  if (v.status !== "VERIFICATION_STATUS_PASSED") return "pending"
  if (!v.passClass || NON_CLEARING_PASS_CLASSES.has(v.passClass)) return "not_clearing"
  if (!info) return "mode_unknown"
  if ((v.livemode === true) !== info.livemode) return "mode_mismatch"
  if (!info.livemode && !allowTestKey) return "test_mode"
  return "passed"
}

/** A pass is fresh for 24 hours after it was decided, unless the engine says otherwise (clearableUntil, brief A8). */
export const PASS_FRESH_MS = 24 * 60 * 60 * 1000

export function passIsFresh(v: Pick<Verification, "decidedAt" | "clearableUntil">, passedAt: Date | string | null | undefined, now = new Date()): boolean {
  if (v.clearableUntil) {
    const until = new Date(v.clearableUntil)
    if (!Number.isNaN(until.getTime())) return until.getTime() > now.getTime()
  }
  const at = v.decidedAt ?? passedAt
  if (!at) return false
  const t = new Date(at).getTime()
  return !Number.isNaN(t) && now.getTime() - t < PASS_FRESH_MS
}
