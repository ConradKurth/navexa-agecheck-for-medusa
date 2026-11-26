# Next.js starter: payment button

In `src/modules/checkout/components/payment-button/index.tsx`, at the top of each
`XxxPaymentButton`'s `handlePayment` (before `stripe.confirmCardPayment` / `placeOrder()`): the
starter's Stripe button confirms the card client-side before it calls `placeOrder()`, so the age
check must run first, before any card authorization.

```tsx
import { ageCheckBlocker, ensureAgeVerified } from "@modules/checkout/components/agecheck/ensure-age-verified"

const handlePayment = async () => {
  setSubmitting(true)
  const blocker = ageCheckBlocker(await ensureAgeVerified().catch(() => null))
  if (blocker) {
    setErrorMessage(blocker)
    setSubmitting(false)
    return
  }
  // ...the starter's own code: confirmCardPayment / placeOrder()
}
```

In `src/app/[countryCode]/(checkout)/layout.tsx`, load the loader pinned with its SRI hash (from
`https://verify.navexa.co/js/manifest.json`, `versions["1.0.1"].files`; the moving `agecheck-1.js`
alias cannot carry one):

```tsx
import Script from "next/script"

<Script
  src="https://verify.navexa.co/js/agecheck-1.0.1.js"
  integrity="sha384-xo57eBf4qeC3Lul6pSHYqt+UN/n1IdnEyJcMwjL7EG5b2Zu9rqY9FRECaojDDyxb"
  crossOrigin="anonymous"
  strategy="afterInteractive"
/>
```

If the storefront sends a Content-Security-Policy (for example from `next.config.js` headers or
middleware), allow `https://verify.navexa.co` in `script-src`, `frame-src` and `connect-src`, and do
not send `Permissions-Policy: camera=()` or `microphone=()` (the ID and selfie step runs in
AgeCheck's frame). See the plugin README, "Content-Security-Policy and Permissions-Policy".

`placeOrder()` can still fail with the plugin's refusal (for example a pass older than 24 hours,
or a ship-to changed after the check): show `error.message`, which is shopper copy.
