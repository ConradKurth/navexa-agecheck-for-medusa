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

In `src/app/[countryCode]/(checkout)/layout.tsx`, load the loader pinned with its SRI hash (both from
`https://verify.navexa.co/js/manifest.json`; the moving `agecheck-1.js` alias cannot carry one):

```tsx
import Script from "next/script"

<Script
  src="https://verify.navexa.co/js/agecheck-1.0.0.js"
  integrity="sha384-<from /js/manifest.json>"
  crossOrigin="anonymous"
  strategy="afterInteractive"
/>
```

`placeOrder()` can still fail with the plugin's refusal (for example a pass older than 24 hours,
or a ship-to changed after the check): show `error.message`, which is shopper copy.
