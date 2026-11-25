import Medusa from "@medusajs/js-sdk"

// The host dashboard's own session (cookie) against its backend; VITE_BACKEND_URL when the dashboard is
// served apart from the backend. @medusajs/js-sdk resolves from the host dashboard at build time.
export const sdk = new Medusa({
  baseUrl: (import.meta as { env?: Record<string, string | undefined> }).env?.VITE_BACKEND_URL || "/",
  debug: false,
  auth: { type: "session" },
})

/** The JSON a failed admin call answered (the plugin's routes send {code, message, agecheck?}). */
export function errorBody(e: unknown): { code?: string; message?: string; agecheck?: unknown } | null {
  const err = e as { status?: number; message?: string; body?: unknown }
  if (err?.body && typeof err.body === "object") return err.body as Record<string, unknown>
  return err?.message ? { message: err.message } : null
}
