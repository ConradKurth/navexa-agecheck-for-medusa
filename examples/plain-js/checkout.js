// Plain JS for a custom storefront: run the age check before the shopper pays. Needs the publishable
// key header on every /store call and the loader on the page, pinned with its SRI hash (from
// https://verify.navexa.co/js/manifest.json, versions["1.0.1"].files):
//   <script src="https://verify.navexa.co/js/agecheck-1.0.1.js"
//           integrity="sha384-xo57eBf4qeC3Lul6pSHYqt+UN/n1IdnEyJcMwjL7EG5b2Zu9rqY9FRECaojDDyxb"
//           crossorigin="anonymous"></script>
// A CSP must allow https://verify.navexa.co in script-src, frame-src and connect-src; no
// Permissions-Policy camera=() or microphone=() (the ID and selfie step runs in AgeCheck's frame).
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
      if (!window.NavexaAgeCheck) {
        // The loader did not load. No window.open here: the click's user gesture is gone after the
        // start fetch, so browsers block the popup. AgeCheck's page in this tab returns the shopper to
        // the plugin's returnUrl (your checkout) when done; the next start answers "passed".
        window.location.assign(answer.hosted_url)
        return new Promise(() => {}) // the page is leaving
      }
      // C2 v2 modal. It never rejects for the shopper's actions: {status: "passed" | "failed"} once
      // AgeCheck decided, {status: "closed"} when the shopper closed it. Either way the server decides:
      await window.NavexaAgeCheck.verify({ url: answer.hosted_url })
      answer = await agecheck(cartId, "refresh")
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
