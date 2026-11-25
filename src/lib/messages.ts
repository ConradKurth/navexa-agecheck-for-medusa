// Shopper-facing copy. Names no vendor, status or check detail. `{minimum_age}` is filled in from the
// organization's minimum age (GetIntegrationInfo), never hard-coded.

export type CheckoutRefusal = "unverified" | "incomplete" | "failed" | "unavailable" | "test_mode" | "non_us" | "ship_to_changed" | "no_address"

const REFUSAL: Record<CheckoutRefusal, string> = {
  unverified: "This order has not been age-verified. Please confirm you are {minimum_age} or older and try again.",
  incomplete: "Your ID check isn't finished yet. Finish it, then try again. You haven't been charged.",
  failed: "We couldn't verify your age with the details provided, so this order can't be placed.",
  unavailable: "Age verification is temporarily unavailable. Please try again in a minute.",
  test_mode: "We can't verify your age for this order right now, so it can't be placed. Please contact us.",
  non_us:
    "Age-restricted items ship only to US addresses, including US territories and APO/FPO addresses. Change the shipping address or remove those items.",
  ship_to_changed: "Your shipping address changed after your age check. Verify your age again for the new address.",
  no_address: "Enter your full shipping address, then verify your age.",
}

export function refusalMessage(code: CheckoutRefusal, minimumAge?: number | null): string {
  return REFUSAL[code].replace("{minimum_age}", String(minimumAge && minimumAge > 0 ? minimumAge : 21))
}

export const MESSAGES = {
  notRequired: "Nothing in your cart needs an age check.",
  pickup: "Pickup orders are age-checked in store.",
  processing: "Your age check is being processed. Try again in a minute to see if it is done.",
  rateLimited: "Too many age check attempts. Please wait a while and try again.",
  afterPayment: "Your age is verified after you place the order; we email you a link if we need anything.",
  completed: "This cart is already checked out.",
} as const

/** The 409 the fulfilment block answers. */
export function heldMessage(status: string): string {
  return `This order is held for age verification (AgeCheck: ${status}). It can't be fulfilled until AgeCheck clears it. See the Age verification panel on the order.`
}

export const ADDRESS_LOCKED_MESSAGE =
  "This order's shipping address is tied to its age verification: AgeCheck clears the order to ship to the verified address only, so its street, city, state, ZIP and country can't be changed. The name and phone can still be edited."
