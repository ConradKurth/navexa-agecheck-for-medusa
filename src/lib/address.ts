// Medusa addresses as AgeCheck Address messages, the US-only rule and the ship-to comparison forms.
// toAgeCheckAddress is Zavro's (lib/agecheck/identity.ts), kept byte-for-byte in what it produces so
// orders Zavro bound before moving onto the plugin still match at GetClearance.
import { createHash } from "crypto"
import type { Address } from "./types"
import { toUspsStateCode } from "./us-states"

export type MedusaAddress = {
  first_name?: string | null
  last_name?: string | null
  address_1?: string | null
  address_2?: string | null
  city?: string | null
  province?: string | null
  postal_code?: string | null
  country_code?: string | null
}

/** Ship-to countries the engine accepts (proto ship_to: the US and its territories). */
export const ACCEPTED_COUNTRIES: ReadonlySet<string> = new Set(["US", "PR", "GU", "VI", "AS", "MP", "UM"])
/** Freely associated states: refused as the country, the region or by ZIP. */
const FREELY_ASSOCIATED = new Set(["FM", "MH", "PW"])
const FREELY_ASSOCIATED_ZIPS = new Set(["96939", "96940", "96941", "96942", "96943", "96944", "96960", "96970"])

export const clean = (v: string | null | undefined): string => (v ?? "").normalize("NFC").trim().replace(/\s+/g, " ")

/** A Medusa address (billing or shipping) as an AgeCheck Address; US regions as USPS codes. */
export function toAgeCheckAddress(a: MedusaAddress): Address {
  const country = clean(a.country_code).toUpperCase()
  const province = clean(a.province)
  let region = ACCEPTED_COUNTRIES.has(country) ? toUspsStateCode(province) ?? province : province
  // Medusa keeps no province for a territory sold as its own country; the territory code is its region.
  if (!region && ACCEPTED_COUNTRIES.has(country) && country !== "US") region = country
  const address: Address = {
    line1: clean(a.address_1),
    city: clean(a.city),
    region,
    postalCode: clean(a.postal_code),
    country,
  }
  const line2 = clean(a.address_2)
  if (line2) address.line2 = line2
  return address
}

/** Whether the address has every field AgeCheck requires. */
export function isComplete(a: Address | null | undefined): a is Address {
  return !!a && !!a.line1 && !!a.city && !!a.region && !!a.postalCode && /^[A-Z]{2}$/.test(a.country)
}

/** Whether AgeCheck verifies an order shipping to `a` (the US, its territories, APO/FPO). */
export function isUsAddress(a: Address): boolean {
  if (!ACCEPTED_COUNTRIES.has(a.country.toUpperCase())) return false
  if (FREELY_ASSOCIATED.has(a.region.trim().toUpperCase())) return false
  return !FREELY_ASSOCIATED_ZIPS.has(a.postalCode.replace(/\s+/g, "").slice(0, 5))
}

/** The address as AgeCheck binds it, or null without a complete one. */
export function shipToOf(a: MedusaAddress | null | undefined): Address | null {
  if (!a) return null
  const address = toAgeCheckAddress(a)
  return isComplete(address) ? address : null
}

const fold = (v: string | undefined) => (v ?? "").toLowerCase().split(/\s+/).filter(Boolean).join(" ")

/** The engine's ship-to comparison form (Address.ShipToCanonical): folded lines, postal code, country. */
export function shipToCanonical(a: Address): string {
  return [fold(a.line1), fold(a.line2), a.postalCode.replace(/\s+/g, "").toUpperCase(), a.country.trim().toUpperCase()].join("\n")
}

/** The data match's comparison (domain.sameResidence): the canonical form with a ZIP+4 read as its ZIP. */
export function sameResidence(a: Address, b: Address): boolean {
  const residence = (x: Address) => {
    const parts = shipToCanonical(x).split("\n")
    if (/^[0-9]{5}/.test(parts[2])) parts[2] = parts[2].slice(0, 5)
    return parts.join("\n")
  }
  return residence(a) === residence(b)
}

/** The cart-check row's key for a ship-to: SHA-256 of the cart id and the canonical form. */
export function shipToHash(cartId: string, a: Address): string {
  return createHash("sha256").update(`agecheck-ship-to-v1\n${cartId}\n${shipToCanonical(a)}`).digest("hex")
}

/** Case-insensitive key over the fields AgeCheck binds (name, phone and company are not among them). */
export const addressLockKey = (a: MedusaAddress): string => JSON.stringify(toAgeCheckAddress(a)).toLowerCase()
