"use client"
// Runs the age check before any card authorization. The C2 v2 loader (window.NavexaAgeCheck, from
// https://verify.navexa.co/js/agecheck-1.0.1.js, pinned with its SRI hash) opens AgeCheck's page in an
// in-page modal; its result is UX only. The plugin's refresh answer is what the storefront acts on,
// and the plugin's validate hook re-checks on the server when the cart completes: THE SERVER DECIDES.
import { refreshAgeCheck, startAgeCheck, type AgeCheckAnswer } from "@lib/data/agecheck"

/**
 * What verify() resolves with (loader 1.0.x). It never rejects for the shopper's actions:
 * "passed" or "failed" once AgeCheck decided, "closed" when the shopper closed the modal. The
 * start() statuses only come back from verify({start}), which this helper does not use.
 */
type VerifyResult = {
  status: "passed" | "failed" | "closed" | "refused" | "not_required" | "unavailable" | (string & {})
  verificationId?: string
  message?: string
}

/** What a verify({start}) start() may answer: a hosted page, or a status with no url. */
type StartAnswer = { url: string; verificationId?: string } | { status: "passed" | "refused" | "not_required" | "unavailable"; message?: string }

declare global {
  interface Window {
    NavexaAgeCheck?: {
      version: string
      verify(
        source: { url: string; verificationId?: string } | { start: () => Promise<StartAnswer> },
        options?: { host?: string; onResult?: (result: VerifyResult) => void; onClose?: () => void; labels?: Record<string, string> }
      ): Promise<VerifyResult>
    }
  }
}

export async function ensureAgeVerified(): Promise<AgeCheckAnswer> {
  const first = await startAgeCheck()
  // Not required (exempt cart, pickup, after-payment mode), already passed, or refused/unavailable
  // with a message: nothing to open.
  if (!first.required || first.status !== "pending" || !first.hosted_url) return first
  if (!window.NavexaAgeCheck) {
    // The loader script did not load (blocked, offline). A new window now would be a popup without
    // the click's user gesture (the server action used it up), which browsers block. AgeCheck's page
    // in this tab instead: it returns to the plugin's returnUrl (this checkout) when the shopper is
    // done, and the next start answers "passed".
    window.location.assign(first.hosted_url)
    return new Promise<AgeCheckAnswer>(() => {}) // the page is leaving
  }
  // Whatever the modal says ("passed", "failed" or "closed"), the plugin's refresh decides.
  await window.NavexaAgeCheck.verify({ url: first.hosted_url })
  return refreshAgeCheck()
}

/** The message to show when the order must not be placed yet, or null to go on. */
export function ageCheckBlocker(answer: AgeCheckAnswer | null): string | null {
  if (!answer) return "Age verification is temporarily unavailable. Please try again in a minute."
  if (!answer.required || answer.status === "passed") return null
  return answer.message ?? "Please verify your age to place this order."
}
