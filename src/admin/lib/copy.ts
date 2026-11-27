// Admin copy for the AgeCheck order widget and settings page.

export const STATUS: Record<string, { label: string; color: "green" | "orange" | "red" | "grey" }> = {
  cleared: { label: "Cleared", color: "green" },
  held: { label: "Held", color: "orange" },
  pending: { label: "Awaiting verification", color: "orange" },
  denied: { label: "Denied", color: "red" },
}

export const REASON: Record<string, string> = {
  no_verification_id: "The order has no verification attached.",
  no_ship_to: "The order has no usable shipping address.",
  invalid_ship_to: "AgeCheck refused the shipping address (it differs from the one verified at checkout).",
  clearance_rejected: "AgeCheck refused the clearance request; check whether the address changed.",
  no_billing_name: "The order has no billing name, which an age check started after the order needs. Add it, then retry.",
  create_rejected: "AgeCheck refused to start an age check for this order (check the billing name, email and address), then retry.",
  create_refused:
    "AgeCheck would not start an age check (no card on file, live mode paused, or not enabled for the account). Fix it in the AgeCheck dashboard, then retry.",
  replayed: "AgeCheck cleared this order before, but that answer was not recorded.",
  not_verified: "The shopper did not pass the age check.",
  not_us: "The order ships outside the US; AgeCheck verifies US addresses only.",
  ship_to_mismatch: "The shipping address differs from the one verified. Restore the verified address, then retry.",
  no_verification: "AgeCheck has no verification for this order.",
  verification_not_found: "AgeCheck has no such verification (a test API key answers so for a live one). Fix the key if so, then retry.",
  verification_bound_elsewhere: "The verification belongs to another order.",
  order_bound_elsewhere: "The order is bound to another verification.",
  release_error:
    "AgeCheck refused to answer for this order (often a fulfilment API key without the clearance scope). Fix the cause, then retry.",
  test_mode_clearance:
    "AgeCheck answered in test mode, which never ships an order. Configure a live fulfilment key; the order is re-checked automatically, or retry.",
}

export const LINK: Record<string, string> = {
  sent: "AgeCheck emailed the shopper a verification link.",
  not_queued: "Test mode: AgeCheck made a link but emailed nobody (test mode emails only your confirmed AgeCheck recipients).",
  links_off: "Not sent: AgeCheck is not sending verification emails yet.",
  no_display_name: "Not sent: set your store name in the AgeCheck dashboard. It is sent on a later check.",
  unavailable: "Not sent: AgeCheck does not offer verification emails yet.",
  disabled: "Not sent: verification emails are turned off in the plugin options (emailLinks).",
  no_email: "Not sent: the order has no valid email.",
  not_allowed: "Not sent: this age check is not waiting on the shopper.",
  refused: "Not sent: AgeCheck refused.",
  not_eligible: "Not sent: a check the shopper started at checkout is never emailed.",
}

/** Shown instead of the Resend button while AgeCheck sends no emails for the store (links_off, unavailable). */
export const LINK_ASKS_AGAIN =
  "Nothing to resend: the plugin asks AgeCheck again on its own while it re-checks this order."

/** A guarded order without any AgeCheck state (summary.untracked): held, never exempt. */
export const UNTRACKED_ORDER = "Untracked order: placed while checks were off or before they started; press Retry clearance."

export const UNTRACKED_ORDER_DETAIL =
  "AgeCheck has never checked this order, and nothing checks it on its own: it stays held. Retry clearance starts the check now; if the shopper still has to verify, the plugin asks AgeCheck to email them a link. An override is made in the Navexa AgeCheck dashboard."

/** An untracked order that shipped in full before anything checked it (summary.shipped_untracked). */
export const SHIPPED_UNTRACKED_ORDER = "Shipped without age verification: every item shipped before AgeCheck checked this order (while checks were off)."

export const SHIPPED_UNTRACKED_ORDER_DETAIL =
  "Nothing is left to hold, so Retry clearance is off: a check now would email the shopper of a shipped order and report the shipment to AgeCheck as uncleared. Confirm the buyer's age yourself if you need to."

export const STAFF_ORDER_WARNING =
  "Not age-verified: staff-created order, and the plugin is set to exempt staff orders (staffOrders: \"exempt\"). Confirm the buyer's age before fulfilling."

/** Settings → AgeCheck: the option rows' labels (capitalised like the rows above them), by status.settings key. */
export const SETTING_LABELS: Record<string, string> = {
  exempt_sales_channel_ids: "Exempt sales channels",
  exempt_metadata: "Exempt metadata rules",
  staff_orders: "Staff orders",
  exempt_pickup: "Exempt pickup orders",
  denied_orders: "Denied orders",
  hold_capture: "Hold payment capture",
  email_links: "Email verification links",
  emit_order_updated: "Emit order.updated",
  allow_test_key: "Allow test keys",
  allow_test_release: "Release on test clearances",
}

/** A label for a settings key without one: "some_key" -> "Some key". */
export const settingLabel = (key: string) => SETTING_LABELS[key] ?? (key.charAt(0).toUpperCase() + key.slice(1)).replace(/_/g, " ")

/** A settings value as the page shows it: yes/no for booleans, "none" for an empty list. */
export const settingValue = (v: unknown): string =>
  typeof v === "boolean"
    ? v
      ? "yes"
      : "no"
    : Array.isArray(v)
      ? v.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join(", ") || "none"
      : String(v)

export const PROBLEMS: Record<string, string> = {
  start_key_missing: "The start API key is not set (startApiKey).",
  fulfillment_key_missing: "The fulfilment API key is not set (fulfillmentApiKey).",
  start_key_unreachable: "AgeCheck did not answer for the start key (wrong key, revoked, or AgeCheck unreachable).",
  fulfillment_key_unreachable: "AgeCheck did not answer for the fulfilment key (wrong key, revoked, or AgeCheck unreachable).",
  start_key_has_clearance: "The start key has the agecheck:clearance scope. Use a key with agecheck:verify only for shopper calls.",
  start_key_lacks_verify: "The start key lacks the agecheck:verify scope.",
  fulfillment_key_lacks_scopes: "The fulfilment key needs both agecheck:verify and agecheck:clearance.",
  keys_different_orgs: "The two keys belong to different AgeCheck accounts.",
  keys_different_modes: "One key is live and the other is a test key.",
  return_origin_not_allowed: "The return URL's origin is not one of your AgeCheck allowed origins: every checkout start fails. Add it in the AgeCheck dashboard.",
  test_mode: "Test mode: a test key never ships an order.",
  no_webhook_secret: "No webhook secret (webhookSecret): orders are released by the 15-minute sweep only.",
  links_blocked: "AgeCheck is not sending verification emails for this store right now.",
}
