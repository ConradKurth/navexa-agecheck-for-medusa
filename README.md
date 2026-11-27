# Navexa AgeCheck for Medusa

`@navexa/agecheck-medusa` adds Navexa AgeCheck age verification to a Medusa v2 store:

- **Before payment** (default): the shopper verifies their age in an in-page modal at checkout,
  and the cart cannot complete until AgeCheck says they passed.
- **After payment** (optional): orders are accepted and held, and AgeCheck emails the shopper a
  link to verify.
- **Fulfilment block**: an order AgeCheck holds cannot be fulfilled or shipped from the admin or
  through the admin API until AgeCheck clears it.

The server decides. An order ships only when AgeCheck's `GetClearance` answers CLEARED in live mode.
The modal and the emailed link only guide the shopper.

Status: 0.1.1, not on npm yet. Install it from the GitHub release tarball until the package is
published. Requires Medusa `^2.22.0` (tested on 2.22.2, and on 2.23.1 with its React 19 admin) and Node 20 or newer.

## Contents

- [How it works](#how-it-works)
- [Install](#install)
- [Wire the checkout check](#wire-the-checkout-check)
- [Options](#options)
- [AgeCheck dashboard setup](#agecheck-dashboard-setup)
- [Storefront](#storefront)
- [Orders, holds and the agecheck_status contract](#orders-holds-and-the-agecheck_status-contract)
- [Turning checks off and back on](#turning-checks-off-and-back-on)
- [Admin](#admin)
- [Events](#events)
- [Test mode](#test-mode)
- [Removing the plugin](#removing-the-plugin)
- [Privacy](#privacy)
- [Development](#development)

## How it works

```
storefront ── POST /store/carts/:id/agecheck/start ──▶ plugin: CreateVerification (no DOB, intended ship-to)
     │◀── {status: "pending", hosted_url} ───────────┘         + CreateHostedSession
     │ NavexaAgeCheck.verify({url: hosted_url})   (in-page modal: AgeCheck's own page)
     │── POST /store/carts/:id/agecheck/refresh ──▶ plugin: GetVerification → {status: "passed"}
     │── complete cart ──▶ completeCartWorkflow validate hook ──▶ agecheckValidateCompleteCart
     │                       (re-reads the verification; refuses anything but a fresh live pass)
order.placed ──▶ AttachOrder ──▶ GetClearance ──▶ order.metadata.agecheck_status = "cleared"
AgeCheck webhook / 15-minute sweep ──▶ the same release run for orders still held
admin fulfil / ship routes ──▶ 409 agecheck_held unless the order is exempt or cleared
shipment.created ──▶ ReportShipment
```

- US ship-to only: the US, its territories (PR, GU, VI, AS, MP, UM) and APO/FPO addresses. Any
  other ship-to is refused at checkout.
- The plugin sends AgeCheck no date of birth. The shopper types it on AgeCheck's own page, or shows
  an ID there.
- The minimum age (18, 19 or 21; default 21) is set per store in the AgeCheck dashboard. The
  plugin has no age setting.

## Install

```bash
npm install https://github.com/ConradKurth/navexa-agecheck-for-medusa/releases/download/v0.1.1/navexa-agecheck-medusa-0.1.1.tgz
# once published: npm install @navexa/agecheck-medusa
```

`medusa-config.ts`:

```ts
module.exports = defineConfig({
  // ...
  plugins: [
    {
      resolve: "@navexa/agecheck-medusa",
      options: {
        startApiKey: process.env.AGECHECK_START_API_KEY,
        fulfillmentApiKey: process.env.AGECHECK_FULFILLMENT_API_KEY,
        webhookSecret: process.env.AGECHECK_WEBHOOK_SECRET,
        returnUrl: process.env.AGECHECK_RETURN_URL, // e.g. https://shop.example/us/checkout?step=review
        mode: "pre-payment",
      },
    },
  ],
})
```

Then run the plugin's migration (it adds two tables, `navexa_agecheck_cart_check` and
`navexa_agecheck_setting`):

```bash
npx medusa db:migrate
```

The migration records when the plugin was installed. **Orders created before that are left alone**:
installing the plugin never holds a store's existing open orders.

## Wire the checkout check

A Medusa workflow hook takes exactly one handler, and a second registration throws at boot. So the
plugin never registers `completeCartWorkflow.hooks.validate` by itself. Pick the case that fits
your app:

**Your app has no validate hook of its own.** Add one file:

```ts
// src/workflows/hooks/agecheck.ts
import "@navexa/agecheck-medusa/hooks/complete-cart"
```

**Your app already has a validate hook.** Call the plugin's check from it:

```ts
// src/workflows/hooks/complete-cart.ts
import { completeCartWorkflow } from "@medusajs/medusa/core-flows"
import { agecheckValidateCompleteCart } from "@navexa/agecheck-medusa"

completeCartWorkflow.hooks.validate(async ({ input, cart }, { container }) => {
  await agecheckValidateCompleteCart({ input, cart }, { container })
  // ...your own checks
})
```

The hook runs on every completion path: the storefront's `POST /store/carts/:id/complete` and a
payment provider's webhook that completes the cart in-process (redirect and 3DS payment methods).
It refuses with `MedusaError` `NOT_ALLOWED` and a message written for the shopper. It runs before
the payment is authorized.

If you forget this step, orders still cannot ship. The plugin holds every guarded order that was
placed without a check, starts a verification for it and emails the shopper a link. It also emits
one `agecheck.alert` with reason `validate_not_wired`.

## Options

| Option | Default | |
|---|---|---|
| `startApiKey` | required | AgeCheck API key with the `agecheck:verify` scope only. Used for shopper calls (start, refresh, "Verify now"). |
| `fulfillmentApiKey` | required | AgeCheck API key with `agecheck:verify` and `agecheck:clearance`. Used for the checkout re-read, binding, links, clearance and shipments. It must be a different key from `startApiKey`: shopper traffic then never uses up the release budget. |
| `returnUrl` | required | Absolute https URL of the storefront checkout (http only for localhost). Its origin must be one of the store's AgeCheck allowed origins. |
| `webhookSecret` | none | Secret of the AgeCheck webhook endpoint. Without it, the webhook route answers 503 and only the 15-minute sweep releases orders: slower, never unsafe. |
| `mode` | `"pre-payment"` | `"pre-payment"`: the cart cannot complete until the shopper passed. `"after-payment"`: orders are accepted and held, and the shopper gets an emailed link. `"off"`: new carts are not checked, but orders already held keep being processed. See [Turning checks off and back on](#turning-checks-off-and-back-on). |
| `orderReturnUrl` | `returnUrl`'s origin + `/` | Where the hosted page sends the shopper after an emailed-link check. `{order_id}` is replaced with the order id. |
| `apiUrl` | `https://verify.navexa.co` | The AgeCheck engine. |
| `exemptSalesChannelIds` | `[]` | Sales channels whose carts and orders are never checked (wholesale, B2B). While any are set, a shopper cannot move a cart to another channel. |
| `exemptMetadata` | `[]` | `[{key, equals}]` or `[{key, present: true}]`. Orders without a cart (imports, OMS-created orders) whose metadata matches are never checked. A checkout order is never exempted this way, because its metadata comes from the cart, which the shopper can edit. A cart that carries such a key is refused. |
| `staffOrders` | `"hold"` | Orders without a cart (staff-created, converted drafts, imports). `"hold"`: the plugin starts a verification for the order and emails the shopper, as in after-payment mode. `"exempt"`: never checked; the order widget warns staff. |
| `exemptPickup` | `true` | Skip carts and orders whose every shipping method is a pickup option (fulfillment set type `pickup`). Staff check ID at the counter. |
| `deniedOrders` | `"cancel"` | What happens when the shopper fails the check. `"cancel"`: Medusa's cancel-order workflow cancels the order, which voids an authorized payment and refunds a captured one. `"hold"`: the order stays held for staff. A test-mode failure is never canceled automatically. |
| `emitOrderUpdated` | `false` | Also emit the core `order.updated` event on every status change. Use it if an OMS re-reads orders on `order.updated`. It is off by default because your own `order.updated` subscribers (emails) would fire too. |
| `holdCapture` | `false` | Also refuse `POST /admin/payments/:id/capture` for a held order. Use it in stores that authorize payment and capture later. |
| `emailLinks` | `true` | Set `false` to never call SendVerificationLink. When it is `true`, AgeCheck still decides whether it sends. |
| `clientIpHeader` | none | Header that holds the client IP behind a trusted proxy, such as `cf-connecting-ip`. Without it, the plugin uses `req.ip`. |
| `rateLimits` | see below | Per-hour limits for the public routes. |
| `allowTestKey` | `false` | Admit test-mode verifications at checkout when the keys are test keys. |
| `allowTestRelease` | `false` | Release orders on a test-mode CLEARED. Ignored when `NODE_ENV` is `production`. |
| `timeoutMs` | `5000` | Timeout for each AgeCheck call. |

Bad options stop Medusa at boot with a list of every problem.

Rate limits (per hour): start 10 per cart, 20 per IP and 2,000 per store; refresh 60 per cart and
120 per IP; order "Verify now" 10 per order and 30 per IP. The counters live in Medusa's cache
module. With the default in-memory cache, each server instance counts on its own. Use the Redis
cache module for shared limits when you run more than one instance.

Suggested environment variables (the plugin reads only its options):

| Env | Option |
|---|---|
| `AGECHECK_START_API_KEY` | `startApiKey` |
| `AGECHECK_FULFILLMENT_API_KEY` | `fulfillmentApiKey` |
| `AGECHECK_WEBHOOK_SECRET` | `webhookSecret` |
| `AGECHECK_MODE` | `mode` |
| `AGECHECK_RETURN_URL` | `returnUrl` |
| `AGECHECK_API_URL` | `apiUrl` |
| `AGECHECK_EXEMPT_SALES_CHANNEL_IDS` | `exemptSalesChannelIds` (comma list) |

## AgeCheck dashboard setup

1. **API keys.** Create two keys: a start key (`agecheck:verify`) and a fulfilment key
   (`agecheck:verify` + `agecheck:clearance`).
2. **Allowed origins.** Add your storefront's origin (for example `https://shop.example`).
   Without it, AgeCheck refuses every hosted session and every checkout start fails. The modal also
   cannot frame AgeCheck's page.
3. **Webhook.** Add an endpoint for `https://<your-medusa-backend>/webhooks/agecheck` and put its
   secret in `webhookSecret`. The plugin accepts only the timestamped `X-Webhook-Signature-V2`
   (5-minute window). A delivery the plugin cannot handle answers 503, so AgeCheck sends it again.
4. **Store name.** Set the store's display name. AgeCheck sends no verification email until it is
   set.

**Settings → AgeCheck** in the Medusa admin shows what AgeCheck says about both keys and lists
anything wrong: the same key twice, a start key with the clearance scope, keys of two accounts, a
return URL origin that is not allowed, test keys, no webhook secret.

## Storefront

The plugin's store routes (all need the publishable key header, as every `/store` route does):

| Route | |
|---|---|
| `POST /store/carts/:id/agecheck/start` | Starts or reuses the cart's check for its ship-to. |
| `POST /store/carts/:id/agecheck/refresh` | Re-reads it after the modal closes. |
| `GET /store/agecheck/config` | `{mode, minimum_age}` for your copy, for example `data-min-age` on the entry gate. |
| `POST /store/orders/:id/agecheck/start` | "Verify now" for a held order: `{hosted_url, expires_at}`. |

Start and refresh always answer HTTP 200 (404 for an unknown cart) with:

```json
{ "v": 1, "required": true, "status": "pending", "hosted_url": "https://verify.navexa.co/v/…", "message": "…", "code": "…" }
```

`status` is one of `none`, `pending`, `passed`, `failed`, `refused` (with `code` `non_us`,
`no_address` or `completed`) or `unavailable` (with `code` `rate_limited`, `test_mode` or
`unavailable`). `message` is shopper copy. The answer never carries a verification id or a key.
`required: false` means nothing to do before payment: an exempt cart, a pickup cart, or
after-payment mode (`after_payment: true`).

Run the check **before** the payment is authorized: start, then the AgeCheck loader's
`NavexaAgeCheck.verify({url: hosted_url})` (an in-page modal), then refresh. The modal's own result
is only for the shopper's experience. Act on refresh, and the plugin re-checks on the server when
the cart completes.

- Next.js starter: [`examples/nextjs-starter`](examples/nextjs-starter): a server action, an
  `ensureAgeVerified()` helper, and the payment-button change (the starter's Stripe button
  confirms the card client-side, so the check goes first).
- Custom storefronts: [`examples/plain-js`](examples/plain-js).

### The loader

Load the loader pinned, with its SRI hash. Version 1.0.1 is the current one; its hashes are in
`https://verify.navexa.co/js/manifest.json` (`versions["1.0.1"].files`):

```html
<script src="https://verify.navexa.co/js/agecheck-1.0.1.js"
        integrity="sha384-xo57eBf4qeC3Lul6pSHYqt+UN/n1IdnEyJcMwjL7EG5b2Zu9rqY9FRECaojDDyxb"
        crossorigin="anonymous"></script>
```

Every versioned file is immutable and served forever, so a pinned version keeps working. The moving
alias `agecheck-1.js` changes, so it cannot carry an SRI hash. Check the manifest for a newer 1.x
before you pin.

`verify()` resolves once and never rejects for anything the shopper does:

| Result | When |
|---|---|
| `{status: "passed" \| "failed", verificationId?}` | AgeCheck's page reported a decision, or the status poll read one |
| `{status: "closed", verificationId?}` | the shopper closed the modal (close button, Escape, or "Return to checkout") |

It rejects only for a caller mistake (a `url` that is not an AgeCheck session page on the host). From
1.0.1 a pass shows **Verified** for about 0.9 seconds before the modal closes. None of these results
lets the order through: always call refresh, and act on its answer.

The loader also accepts `verify({start: () => Promise<{url} | {status, message?}>})`. In that form,
a `start()` answer with no `url` resolves at once with its status and opens nothing. That status is
`passed`, `refused`, `not_required` or `unavailable`; any other status rejects. The plugin's start
answer is not in that shape (it says `pending` with a `hosted_url`, `required: false`, or `failed`),
so the examples call start themselves and pass only `{url: hosted_url}` to `verify()`. If you use
the `start` form, map the answer: `hosted_url` to `{url}`, `required: false` to `not_required`,
and `passed`, `refused` and `unavailable` unchanged. Handle `failed` and `none` yourself; do not
pass them on.

If the loader did not load (blocked or offline), send the shopper to `hosted_url` in the same tab,
as the examples do. Do not open a new window there: after the start round trip the click's user
gesture is gone, and browsers block the popup. AgeCheck's page sends the shopper back to
`returnUrl` when they are done, and the next start answers `passed`.

### Content-Security-Policy and Permissions-Policy

If your storefront sends a Content-Security-Policy, it must allow:

- `script-src https://verify.navexa.co` for the loader (or your own copy's origin);
- `frame-src https://verify.navexa.co` for the modal's frame (the ID check's provider is nested
  inside AgeCheck's frame, so your page never frames it);
- `connect-src https://verify.navexa.co` for the status poll.

Do not send a `Permissions-Policy` that turns off the camera or microphone (`camera=()`,
`microphone=()`): the browser then blocks them inside the frame, and the ID and selfie step cannot
run. The loader asks for exactly `allow="camera; microphone; fullscreen; clipboard-write"` on the
frame. You do not need a `camera *` policy.

Your storefront's origin must also be one of the store's AgeCheck allowed origins (see
[AgeCheck dashboard setup](#agecheck-dashboard-setup)). AgeCheck checks it before it allows the
frame, sends messages to the page, or answers the status poll's CORS request.

An optional free entry gate ("Are you 21 or older?") comes with the same loader. Its minimum age
should be the store's minimum age from `GET /store/agecheck/config`. The gate is a
self-confirmation only. It is not age verification and does not replace this plugin's check.

## Orders, holds and the agecheck_status contract

Every order the plugin guards carries `metadata.agecheck_status`:

| Value | Meaning |
|---|---|
| `held` | Placed; not checked yet (set at checkout, so an OMS sees it from its first read). |
| `pending` | AgeCheck is waiting on the shopper or still checking. |
| `denied` | The check failed, or the order cannot be verified (`agecheck_reason` says why). |
| `cleared` | AgeCheck cleared the order: it may ship. |

**An external OMS or 3PL must ship only when `agecheck_status` is exactly `"cleared"`.** Treat an
absent key on an order you know is age-restricted as held. Only the plugin writes `agecheck_*`
keys: the admin and store routes refuse any write to them (`POST /admin/orders/:id`,
`POST /admin/draft-orders` and `POST /admin/draft-orders/:id` answer `409 agecheck_metadata_locked`,
since a converted draft keeps its metadata), and the generic workflow runner refuses the
workflows behind those routes. As a second line, the plugin's own fulfilment block counts an order
as cleared only when `agecheck_status` is `"cleared"` together with the `agecheck_verification_id`
and `agecheck_cleared_at` it always writes with it, and every release run first drops `agecheck_*`
state the plugin cannot have written (alert reason `foreign_state`).

The key names and values are the ones Zavro's own AgeCheck code used, so existing integrations
keep working. Other keys: `agecheck_verification_id`, `agecheck_reason`, `agecheck_bound_by`
(`checkout` or `order`), `agecheck_attached_at`, `agecheck_cleared_at`, `agecheck_link_state`,
`agecheck_link_expires_at`, `agecheck_shipment_reported_at`, `agecheck_denial`, and timestamps.

Which orders are guarded: every order the store takes, except exempt sales channels, cartless
orders that match `exemptMetadata`, all-pickup orders (`exemptPickup`), cartless orders with
`staffOrders: "exempt"`, orders older than the plugin's install, and orders placed while the mode
was `"off"` (see the next section). An order that carries an `agecheck_*` key stays guarded
whatever the settings say later: changing settings never releases a held order.

**The fulfilment block.** These admin routes answer `409` while an order is held:

- `POST /admin/orders/:id/fulfillments`
- `POST /admin/orders/:id/fulfillments/:fulfillment_id/shipments`
- `POST /admin/orders/:id/fulfillments/:fulfillment_id/mark-as-delivered`
- `POST /admin/fulfillments` (with an `order_id`)
- `POST /admin/fulfillments/:id/shipment`
- `POST /admin/payments/:id/capture` (only with `holdCapture`)

The answer is `{"code": "agecheck_held", "status": "...", "message": "..."}`. The dashboard's
Create fulfillment and Mark as shipped buttons use these routes. The generic
`POST /admin/workflows-executions/:workflow_id/run` refuses the fulfilment, shipment,
order-update, order-create and draft-order update and convert workflows outright. The shipping address (street, city, state, ZIP, country) of an
order that carries `agecheck_status`, cleared ones included, cannot be changed, because AgeCheck
clears an order for the address it verified. The name and phone can still be edited. The one
exception is an order denied for `ship_to_mismatch`: restore the verified address, then retry.

Code that fulfils orders in-process, outside these routes (another plugin, a 3PL integration
calling `createOrderFulfillmentWorkflow` directly), must check first:

```ts
import { assertAgeCheckCleared, ensureAgeCheckClearedStep } from "@navexa/agecheck-medusa"

await assertAgeCheckCleared(container, orderId) // throws AgeCheckHeldError (NOT_ALLOWED) while held
// or, inside your own workflow, before the step that calls the fulfilment provider:
ensureAgeCheckClearedStep({ order_id: orderId })
```

If an uncleared order ships anyway, the plugin stamps `agecheck_shipped_uncleared_at`, emits an
`agecheck.alert`, and still reports the shipment. AgeCheck flags such shipments to its operators.

**Denied orders** are canceled by default (`deniedOrders: "cancel"`), which voids or refunds the
payment. There is no local "release anyway" button. An override is made in the Navexa AgeCheck
dashboard (members only, recorded in the audit log); then press **Retry clearance** on the order.

## Turning checks off and back on

With `mode: "off"` the plugin checks no new cart and processes no new order, so an order placed
then carries no `agecheck_*` key. Orders that were already held keep being processed. (Before
0.1.1, such an order was held as soon as the mode was back on, and nothing ever checked it: the
fulfilment block answered `409 agecheck_held` and no one was told.)

**How an order placed while off is recognized.** The process that places the order writes a mark
for it, but only if that process itself runs with mode `"off"` at that moment:

- a checkout: the validate hook (`agecheckValidateCompleteCart`) marks the cart it admits. It runs
  in the process that completes the cart on every path: the storefront route, a payment webhook,
  a `medusa exec` script. The mark counts only for the order that completion creates: an order
  created from that cart after the mark, within 10 minutes of it.
- a draft order: `POST /admin/draft-orders/:id/convert-to-order` marks the order once it has
  answered 2xx.

The mark records the mode, the process's boot id and the time. It lives in the plugin's own table
(`navexa_agecheck_setting`, keys `placed_while_off:...`), which no route, no cart or order metadata
and no import can write. A process running in another mode never writes a mark. At checkout, before
it decides, it records that it saw the cart (key `on_seen:cart:<id>`, written whether it refuses or
admits the cart, and only by a process whose mode is not `"off"`). From then on no mark on that
cart exempts an order: the plugin cannot tell which process placed it. Each later check of the cart
rewrites the row. The release sweep deletes it 30 days after the cart was last checked, and deletes
the cart's mark first, so that mark never counts again and the order stays held. The
`order.placed` subscriber writes no mark: the worker that runs it is not always the process that
placed the order.

When the mode is back on, an order with no `agecheck_*` key and a valid mark is exempt (reason
`placed_while_off`). It ships without AgeCheck, and the order panel warns that it was never
age-verified. An order with an `agecheck_*` key stays guarded, mark or not.

**An order without a valid mark stays held, as in 0.1.0.** This happens when the process crashed
before writing the mark, the validate hook is not wired, a process with checks on had seen the cart
(see "During the restart" below), a draft was converted without the plugin's route (host code
calling `convertDraftOrderWorkflow`), or the order was created around every workflow (a script
calling the order module, an import). Such an order is never stranded silently:

- the order panel shows "Untracked order: placed while checks may have been off; press Retry
  clearance". **Retry clearance** starts the check: the plugin binds a verification to the order
  and, if the shopper still has to verify, asks AgeCheck to email them a link.
- the 15-minute release sweep emits one `agecheck.alert` with reason `untracked_order` per such
  order, once it has not changed for 15 minutes. The sweep walks orders in the order they last
  changed, so it also reaches an order that becomes untracked long after it was created: a draft
  keeps its creation time when it is converted. It records each order it alerted
  (`untracked_alerted:<order id>`), so an order that changes again is not alerted twice.

To turn checks off and back on safely:

1. Set `mode: "off"` (for example `AGECHECK_MODE=off`) on every Medusa process, servers and
   workers, and restart them.
2. To turn checks back on, set the mode on every process again and restart them. Then watch for
   `untracked_order` alerts, and press **Retry clearance** on each order they name, or cancel it.

**During the restart, processes run different modes.** Servers and workers never restart at the same
instant, and a payment webhook completes the cart in the worker, not in the server that answered the
storefront. Medusa's default locking provider is in memory, so it does not stop two processes from
completing the same cart at once; only a shared provider (Redis or Postgres locking) does. Checks
fail closed here: an order from a cart a process with checks on has seen is held even when an off
process marked the cart, for example a cart a pre-payment server refused and an off worker then
completed from the payment webhook. Such an order is alerted like any other untracked order.

A process that runs with mode `"off"` by mistake (a canary, a one-off script, a worker that kept
its old setting) marks only the orders it places itself. It never exempts an order that another
process placed, nor one from a cart a process with checks on has seen.

## Admin

- **Order page → Age verification** shows the status, the reason, the verification id, the
  emailed link's state and when it expires. It has two buttons. **Retry clearance** appears for an
  order held for review: a changed address, a refused request, test mode. **Resend verification
  email** appears for an after-payment check; it sends a new link, and the old one stops working.
  While AgeCheck is not sending verification emails for the store, the button is hidden: the
  plugin asks again on its own while it re-checks the order. For staff orders the merchant set to
  `exempt`, and for orders placed while the mode was `"off"`, the panel shows a warning. A guarded
  order with no AgeCheck state shows "Untracked order: placed while checks may have been off; press
  Retry clearance".
- **Settings → AgeCheck** is a read-only status page (see above).
- Routes: `GET /admin/orders/:id/agecheck`, `POST /admin/orders/:id/agecheck/retry`,
  `POST /admin/orders/:id/agecheck/send-link`, `GET /admin/agecheck/status`.

## Events

The plugin emits two events. It has no error-tracking dependency of its own.

- `agecheck.order_status_changed` with `{order_id, status, reason}`.
- `agecheck.alert` with `{reason, level, message, order_id?, verification_id?, code?, rpc?, extra?}`.
  `reason` is one of `release_error`, `sweep_expired`, `test_mode_checkout`, `test_mode_clearance`,
  `hosted_session_failed`, `validate_not_wired`, `shipped_uncleared`, `report_shipment_failed`,
  `report_shipments_job`, `links_blocked`, `denied_cancel_failed`, `hold_stale`, `review`,
  `foreign_state` or `untracked_order`.
  Alerts carry ids and codes only, never identity or address data.

```ts
// src/subscribers/agecheck-alerts.ts: send AgeCheck alerts to your error tracker
import type { SubscriberArgs, SubscriberConfig } from "@medusajs/framework"
import type { AgeCheckAlert } from "@navexa/agecheck-medusa"

export default async function ({ event: { data } }: SubscriberArgs<AgeCheckAlert>) {
  // e.g. Sentry.captureMessage(`agecheck: ${data.message}`, { level: data.level, fingerprint: ["agecheck", data.reason] })
}
export const config: SubscriberConfig = { event: "agecheck.alert" }
```

Jobs: `navexa-agecheck-release-sweep` runs every 15 minutes and re-asks about held orders. It
also raises one `untracked_order` alert for each guarded order that carries no AgeCheck state.
`navexa-agecheck-report-shipments` runs daily and backfills shipment reports. Subscribers rethrow
transient errors. Only an event bus with retries runs them again (the Redis event bus with
`attempts > 1`). The sweep is the backstop either way.

## Test mode

With test keys, AgeCheck decides verifications with its simulator and never bills them. By default
the plugin refuses every guarded checkout with a test key (`allowTestKey`), and never releases an
order on a test-mode answer (`allowTestRelease`, ignored in production). The order panel shows
TEST MODE while the fulfilment key is a test key.

## Removing the plugin

Removing the plugin removes its fulfilment block, so orders it still holds become shippable from
the admin. Before you remove it: resolve or cancel every order whose `agecheck_status` is not
`cleared`, and keep any OMS rule that reads `agecheck_status`. The metadata stays on the orders. The
plugin's two tables can be dropped after removal.

## Privacy

- To AgeCheck the plugin sends the ship-to address. At checkout it also sends the billing name and
  billing address, only when the billing address is the US ship-to (for AgeCheck's data match).
  After an order is placed it sends the billing name, email and address for an emailed check. For a
  signed-in customer it sends the Medusa customer id as `customer_ref`; AgeCheck stores only a keyed
  hash of it. It never sends a date of birth.
- The plugin's own tables store ids, statuses and a SHA-256 hash of the cart id with the ship-to,
  never the address itself. A mark for an order placed while the mode was `"off"` holds the cart or
  order id, a random process id and a time. The hash is not keyed: anyone who can read the table and guesses an
  address can test it. Order metadata holds ids, statuses and timestamps.
- Requests from shoppers to access or delete their AgeCheck data are handled by Navexa AgeCheck:
  forward them to support@navexa.co.

## Development

```bash
npm install
npm run typecheck
npm run test:unit                 # unit specs (no database)
npm run test:mock                 # the mock engine's own tests
npm run build                     # medusa plugin:build -> .medusa/server
DB_HOST=localhost DB_PORT=5432 DB_USERNAME=postgres DB_PASSWORD=postgres npm run test:integration
npm pack --json > pack.json && node scripts/check-pack.mjs pack.json navexa-agecheck-medusa-*.tgz
```

The integration suite boots two fixture Medusa apps (`integration-tests/app`, which has its own
validate hook, and `integration-tests/app-hook-module`, which imports the opt-in hook module). They
load the **built** plugin by its package name and talk to a mock AgeCheck engine
(`tests/mock-agecheck`) that the suite starts itself. Its Connect RPCs are vendored from the
WooCommerce plugin's mock. Its embedded hosted page (`/v/<token>?embed=1`, the page the loader's
modal frames) is the shared AgeCheck mock (`agecheck-js/mock`), mounted unchanged as
`hosted-engine.mjs`. The header of `tests/mock-agecheck/server.mjs` records both sources. To try a
storefront against it with a local loader build, run
`node tests/mock-agecheck/server.mjs --js-dir <agecheck-js/dist>` and pass the mock as the loader's
`host`. `integration-tests/http/mode-off.spec.ts` also runs `integration-tests/app` through the
Medusa CLI (`db:migrate`, `exec`, `start`) with mode `"off"` before its own boot, as a deploy does.

## License

MIT
