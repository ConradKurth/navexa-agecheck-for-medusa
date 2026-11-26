// "Verify now" on the order confirmation / order page for a held order (after-payment mode, a staff
// order, or a check the shopper abandoned): a fresh hosted link, opened in the same modal.
export async function verifyOrderNow(medusaUrl, publishableKey, orderId) {
  const res = await fetch(`${medusaUrl}/store/orders/${orderId}/agecheck/start`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-publishable-api-key": publishableKey },
    body: "{}",
  })
  const body = await res.json()
  if (!res.ok) return { ok: false, message: body.message } // 409 age_verified: nothing to do
  // Resolves {status: "passed" | "failed" | "closed"}; UX only. The order is released by AgeCheck's
  // webhook (or the plugin's sweep), never by this page.
  const result = await window.NavexaAgeCheck.verify({ url: body.hosted_url })
  return { ok: true, status: result.status }
}
