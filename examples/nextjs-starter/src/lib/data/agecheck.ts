"use server"
// Next.js starter (medusajs/nextjs-starter-medusa): server actions for the plugin's store routes.
// The browser never sees a verification id or an API key; the plugin answers
// {v, required, status, hosted_url?, message?, code?}.
import { sdk } from "@lib/config"
import { getAuthHeaders, getCartId } from "./cookies"

export type AgeCheckAnswer = {
  v: 1
  required: boolean
  status: "none" | "pending" | "passed" | "failed" | "refused" | "unavailable"
  hosted_url?: string
  message?: string
  code?: string
  after_payment?: boolean
}

async function call(path: "start" | "refresh"): Promise<AgeCheckAnswer> {
  const id = await getCartId()
  return sdk.client.fetch<AgeCheckAnswer>(`/store/carts/${id}/agecheck/${path}`, {
    method: "POST",
    // A signed-in shopper's token lets the plugin send customer_ref (per-store reuse).
    headers: { ...(await getAuthHeaders()) },
  })
}

export async function startAgeCheck() {
  return call("start")
}

export async function refreshAgeCheck() {
  return call("refresh")
}
