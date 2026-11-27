# Changelog

All notable changes to `@navexa/agecheck-medusa`. The version line is the plugin's own semver
(`1.0.0` once a store has run live checkout on it).

## 0.1.1 (2026-11-26)

### Fixed

- An order placed while `mode` was `"off"` carries no `agecheck_*` key. When the mode came back on,
  0.1.0 held it: the fulfilment block answered `409 agecheck_held`, the release sweep never picked it
  up, and no one was told. Now the process that places the order marks it, but only when that
  process itself runs with mode `"off"`: the validate hook marks the cart it admits, and
  `POST /admin/draft-orders/:id/convert-to-order` marks the converted order once it has answered
  2xx. The mark records the mode, the process's boot id and the time, in the plugin's settings table
  (no migration), where no route, metadata or import can write it. A process in another mode never
  writes a mark. Before it decides, its checkout records that it saw the cart (`on_seen:cart:<id>`,
  on refusal and admission alike), and no mark on such a cart exempts an order: during a rolling
  restart a process with checks on and an off process can both complete one cart (Medusa's default
  lock is per process), and a pre-payment server can refuse a cart that an off worker then completes
  from the payment webhook. A checkout mark counts only for an order created after it, within 10
  minutes. An untracked order with a valid mark is exempt (reason `placed_while_off`); the order
  panel warns that it was never age-verified. The `order.placed` subscriber writes no mark: the
  worker that runs it is not always the process that placed the order. Each later check of the
  cart rewrites its `on_seen` row; the release sweep deletes the row 30 days after the last one, and
  deletes the cart's mark first, so a mark the row voided never counts again.
- An order without a valid mark stays held, as before (a crash, a host without the validate hook, a
  cart a process with checks on had seen, a draft converted outside the plugin's route, an order
  created around every workflow). It is no longer stranded silently: the release sweep emits one
  `agecheck.alert` with reason `untracked_order` per such order, and the order panel shows
  "Untracked order: placed while checks may have been off; press Retry clearance" (summary field
  `untracked`). The sweep walks orders in the order they last changed, so it also reaches a draft
  converted long after it was created, and records each order it alerted
  (`untracked_alerted:<order id>`) so none is alerted twice.
- Retry clearance on such an order no longer raises a misleading `validate_not_wired` alert.

### Added

- `GET /admin/orders/:id/agecheck` answers `placed_while_off`, and its summary carries `untracked`.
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
