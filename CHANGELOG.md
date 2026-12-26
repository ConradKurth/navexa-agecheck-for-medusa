# Changelog

All notable changes to `@navexa/agecheck-medusa`. The version line is the plugin's own semver
(`1.0.0` once a store has run live checkout on it).

## 0.1.5 (2026-12-26)

### Changed

- `homepage` is the AgeCheck product site (`https://agecheck.navexa.co`) again, and `bugs` lists the
  support email (`support@navexa.co`) next to the issue tracker. No code change from 0.1.4.

## 0.1.4 (2026-12-26)

### Changed

- The source repository is public and linked from the npm package page
  (`github.com/ConradKurth/navexa-agecheck-for-medusa`). Published with npm provenance. No code
  change from 0.1.3.

## 0.1.3 (2026-12-25)

### Changed

- Published on the public npm registry as `@navexa/agecheck-medusa`; install it with
  `npm install @navexa/agecheck-medusa` instead of the release tarball. No code change from 0.1.2.
- Tagged for the Medusa integrations directory (`medusa-plugin-other`). The package no longer
  links the source repository, which is private.

## 0.1.2 (2026-12-24)

### Changed

- Built with Medusa 2.24.3 (`medusa plugin:build`). Medusa 2.23 moved the admin to React 19 and
  Vite 8 and asks plugin authors to rebuild every plugin with admin pages; the order panel and
  Settings → AgeCheck bundle now comes from that build. No source change.
- Peer range is now `^2.23.0` for `@medusajs/admin-sdk`, `cli`, `framework` and `medusa`: a store on
  2.22 keeps 0.1.1.
- Development dependencies: Medusa 2.24.3, `@medusajs/ui` 4.3.6, React 19.3, Vite 8.

## 0.1.1 (2026-11-27)

### Fixed

- An order placed while `mode` was `"off"` carries no `agecheck_*` key, and 0.1.0 held it without
  telling anyone once the mode was back on: the fulfilment block answered `409 agecheck_held`, the
  release sweep never picked it up, and nothing re-checked it. Such an order is still held, by
  design: the plugin never exempts an order because of the mode it was placed in, and records
  nothing about the mode. What changed is that it is no longer stranded silently:
  - the release sweep emits one `agecheck.alert` with reason `untracked_order` per guarded order
    that carries no AgeCheck state (placed while off, a draft converted then, or an order created
    around every workflow), once the order has not changed for 15 minutes. It walks orders in the
    order they last changed, keeping its place in the plugin's settings table (no migration), skips
    exempt sales channels in its query, and does nothing while the mode is `"off"`. It records each
    order it alerted (`untracked_alerted:<order id>`), so each is alerted once, also a draft
    converted long after it was created.
  - the order panel shows "Untracked order: placed while checks were off or before they started;
    press Retry clearance" (summary field `untracked`).
  - **Retry clearance** on such an order binds an order-bound verification and asks AgeCheck to
    email the shopper a link; it no longer raises a misleading `validate_not_wired` alert. Staff can
    also use an override in the AgeCheck dashboard.
  - an untracked order that was fulfilled and shipped in full while off (every item fulfilled,
    every live fulfilment shipped) is neither alerted nor retried: nothing is left to hold, and a
    retry would email the shopper of a shipped order and report the shipment to AgeCheck as
    uncleared. The sweep counts it (`untracked_shipped`); the panel says "Shipped without age
    verification" and Retry clearance answers `409 already_shipped`. A partly shipped order is
    alerted and held like the others.

### Added

- The order summary (`GET /admin/orders/:id/agecheck`) carries `untracked` and
  `shipped_untracked`, and `retry.refusal` can be `already_shipped`. Every field 0.1.0 had is
  unchanged.
- `agecheck.alert` reason `untracked_order`.
- README: [Turning checks off and back on](README.md#turning-checks-off-and-back-on).

## 0.1.0 (2026-11-26)

First release. Requires Medusa `^2.22.0` and Node 20 or newer. CI runs Medusa 2.22.2 (pinned) and
the current `latest` (2.23.1 on 2026-11-26, with its React 19 admin).

### Checkout

- Pre-payment mode (default): `POST /store/carts/:id/agecheck/start` and `/refresh` start or reuse
  the cart's AgeCheck verification for its US ship-to and answer
  `{v, required, status, hosted_url?, message?, code?}` (HTTP 200; 404 for an unknown cart). The storefront
  opens `hosted_url` with the AgeCheck loader (`agecheck-1.0.1.js`) in an in-page modal.
- `agecheckValidateCompleteCart`, the `completeCartWorkflow` validate check, re-reads the verification
  with the fulfilment key on every completion path and refuses anything but a live pass under 24
  hours old (a test pass only with `allowTestKey`), for the ship-to the shopper verified. Wire it
  yourself, or import the opt-in hook
  module `@navexa/agecheck-medusa/hooks/complete-cart`.
- After-payment mode: orders are accepted and held, and AgeCheck emails the shopper a link
  (`POST /store/orders/:id/agecheck/start` for a "Verify now" button).
- `GET /store/agecheck/config` (`{mode, minimum_age}`) for storefront copy and the entry gate.
- Exemptions: sales channels, metadata rules for cartless orders, all-pickup carts and orders,
  staff orders (held by default), orders placed before the install. A cart cannot claim an
  exemption.
- US ship-to only (the US, its territories and APO/FPO); rate limits on the public routes.

### Orders

- Order release: `order.placed`, the AgeCheck webhook (`/webhooks/agecheck`) and a 15-minute sweep
  run AttachOrder, then GetClearance. `metadata.agecheck_status` (`held`, `pending`, `denied`,
  `cleared`) is the contract an OMS or 3PL ships on. Only the plugin writes `agecheck_*` keys:
  the admin order and draft-order routes and the workflow runner refuse those writes.
- Fulfilment block: an order that is not cleared cannot be fulfilled or shipped from the admin or
  the admin API (`409 agecheck_held`), and with `holdCapture` its payment cannot be captured.
- Failed checks cancel the order by default (`deniedOrders: "cancel"`); a test-mode denial never
  cancels.
- Shipment reports to AgeCheck (`shipment.created` and a daily backfill).
- Events: `agecheck.order_status_changed` and `agecheck.alert` (ids and codes only).

### Admin

- Order page widget "Age verification": status, reason, verification, the emailed link's state,
  Retry clearance and Resend verification email. Resend is hidden while AgeCheck is not sending
  verification emails for the store; the plugin asks again on its own.
- Settings → AgeCheck: a read-only status page for both keys, the webhook, the options and every
  configuration problem.

### Docs and tests

- README: install, hook wiring, options, AgeCheck dashboard setup, the storefront loader
  (1.0.1 pinned with its SRI hash, the `verify()` result shape, CSP and Permissions-Policy), the
  `agecheck_status` contract, test mode, privacy. Next.js starter and plain-JS storefront examples.
- Unit specs, the mock AgeCheck engine's own tests, and an integration suite of two fixture Medusa
  apps against Postgres. The mock's embedded hosted page is the shared AgeCheck mock
  (`agecheck-js/mock`), mounted in the Connect RPC mock vendored from the WooCommerce plugin.
