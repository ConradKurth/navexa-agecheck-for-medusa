// Plain JS for a custom storefront: run the age check before the shopper pays. Needs the publishable
// key header on every /store call and the loader on the page:
//   <script src="https://verify.navexa.co/js/agecheck-1.0.0.js"
//           integrity="sha384-<from https://verify.navexa.co/js/manifest.json>" crossorigin="anonymous"></script>
const MEDUSA_URL = "https://api.shop.example" // your Medusa backend
const PUBLISHABLE_KEY = "pk_..." // your storefront's publishable API key

async function agecheck(cartId, action) {
  const res = await fetch(`${MEDUSA_URL}/store/carts/${cartId}/agecheck/${action}`, {
    method: "POST",
    credentials: "include", // a signed-in shopper's session (customer_ref for per-store reuse)
    headers: { "content-type": "application/json", "x-publishable-api-key": PUBLISHABLE_KEY },
    body: "{}",
  })
  if (!res.ok) throw new Error(`agecheck ${action}: HTTP ${res.status}`)
  return res.json() // {v, required, status, hosted_url?, message?, code?}
}

/** Resolves {ok: true} when the shopper may pay, else {ok: false, message}. */
export async function ensureAgeVerified(cartId) {
  let answer
  try {
    answer = await agecheck(cartId, "start")
    if (answer.required && answer.status === "pending" && answer.hosted_url) {
      // C2 v2: the modal; never rejects for the shopper's actions (closing resolves {status: "closed"}).
      await window.NavexaAgeCheck.verify({ url: answer.hosted_url })
      answer = await agecheck(cartId, "refresh") // the server's answer, not the modal's, decides
    }
  } catch {
    return { ok: false, message: "Age verification is temporarily unavailable. Please try again in a minute." }
  }
  if (!answer.required || answer.status === "passed") return { ok: true }
  return { ok: false, message: answer.message || "Please verify your age to place this order." }
}

// placeOrderButton.addEventListener("click", async (event) => {
//   event.preventDefault()
//   const age = await ensureAgeVerified(cartId)
//   if (!age.ok) return showError(age.message)
//   // ...authorize the payment, then POST /store/carts/:id/complete
// })
