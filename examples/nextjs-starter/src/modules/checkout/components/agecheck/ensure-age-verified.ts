"use client"
// Runs the age check before any card authorization. The C2 v2 loader (window.NavexaAgeCheck, from
// https://verify.navexa.co/js/agecheck-<version>.js) opens AgeCheck's page in an in-page modal; its
// result is UX only. The plugin's refresh answer is what the storefront acts on, and the plugin's
// validate hook re-checks on the server when the cart completes: THE SERVER DECIDES.
import { refreshAgeCheck, startAgeCheck, type AgeCheckAnswer } from "@lib/data/agecheck"

type VerifyResult = { status: "passed" | "failed" | "closed" | string; verificationId?: string; message?: string }

declare global {
  interface Window {
    NavexaAgeCheck?: { verify(source: { url: string }, options?: { host?: string }): Promise<VerifyResult> }
  }
}

export async function ensureAgeVerified(): Promise<AgeCheckAnswer> {
  const first = await startAgeCheck()
  // Not required (exempt cart, pickup, after-payment mode), already passed, or refused/unavailable
  // with a message: nothing to open.
  if (!first.required || first.status !== "pending" || !first.hosted_url) return first
  if (window.NavexaAgeCheck) {
    // Never rejects for what the shopper does: closing the modal resolves {status: "closed"}.
    await window.NavexaAgeCheck.verify({ url: first.hosted_url })
  } else {
    // The loader script did not load (blocked, offline): AgeCheck's page in a new window.
    window.open(first.hosted_url, "navexa-agecheck")
    await new Promise((resolve) => window.addEventListener("focus", resolve, { once: true }))
  }
  return refreshAgeCheck()
}

/** The message to show when the order must not be placed yet, or null to go on. */
export function ageCheckBlocker(answer: AgeCheckAnswer | null): string | null {
  if (!answer) return "Age verification is temporarily unavailable. Please try again in a minute."
  if (!answer.required || answer.status === "passed") return null
  return answer.message ?? "Please verify your age to place this order."
}
