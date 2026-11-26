// Whether a cart or an order needs AgeCheck: one function used by start, validate, the release run,
// the sweep and the fulfilment block. An order that carries agecheck_status or
// agecheck_verification_id stays guarded in every mode and whatever the exemptions say (changing
// settings never releases a held order); orders created before the plugin was installed are left
// alone, and so is an untracked order a process in mode "off" marked when it placed it
// (off-marks.ts).
import { validOffMark, type OffMarks } from "./off-marks"
import type { ExemptMetadataRule, ResolvedOptions } from "./options"
import { AGECHECK_STATUS_KEY, AGECHECK_VERIFICATION_ID_KEY } from "./types"

export type RequirementOptions = Pick<ResolvedOptions, "mode" | "exemptSalesChannelIds" | "exemptMetadata" | "staffOrders" | "exemptPickup">

export type ExemptReason =
  | "mode_off"
  | "exempt_channel"
  | "exempt_metadata"
  | "pickup"
  | "staff_order_exempt"
  | "before_install"
  | "no_items"
  /** An untracked order a process in mode "off" marked when it placed it (off-marks.ts). */
  | "placed_while_off"

export type Requirement = { guarded: true; tracked: boolean; staffOrder: boolean } | { guarded: false; reason: ExemptReason }

export type RequirementSubject = {
  kind: "cart" | "order"
  metadata?: Record<string, unknown> | null
  sales_channel_id?: string | null
  /** Orders only: the cart the order was placed from (null for staff-created, converted and imported orders). */
  cart_id?: string | null
  /** True when every shipping method is a pickup option (and there is at least one). */
  allPickup?: boolean
  created_at?: Date | string | null
  /** Orders only: the order's id (a draft_order mark names it). */
  id?: string | null
  /**
   * Orders only: the marks a process in mode "off" stored when it placed the order, and the cart's
   * on_seen row, read from the plugin's own table and never from metadata (orderRequirement reads
   * them for an untracked order the rules would otherwise hold). Only a valid mark exempts
   * (validOffMark).
   */
  offMarks?: OffMarks | null
}

const present = (v: unknown): v is string => typeof v === "string" && v !== ""

/** The metadata keys exemptMetadata rules name: a shopper may never set them on a cart. */
export function exemptMetadataKeys(options: Pick<ResolvedOptions, "exemptMetadata">): string[] {
  return options.exemptMetadata.map((r) => r.key)
}

/** Whether an order is on the AgeCheck track already (its keys are sticky). */
export function isTracked(metadata: Record<string, unknown> | null | undefined): boolean {
  const m = metadata ?? {}
  return present(m[AGECHECK_STATUS_KEY]) || present(m[AGECHECK_VERIFICATION_ID_KEY])
}

export function matchesExemptMetadata(metadata: Record<string, unknown> | null | undefined, rules: ExemptMetadataRule[]): boolean {
  const m = metadata ?? {}
  return rules.some((rule) => {
    const value = m[rule.key]
    if ("present" in rule) return value !== undefined && value !== null && value !== ""
    return value !== undefined && value !== null && String(value) === rule.equals
  })
}

export function evaluateRequirement(subject: RequirementSubject, options: RequirementOptions, installedAt: Date | null): Requirement {
  const staffOrder = subject.kind === "order" && !present(subject.cart_id ?? undefined)
  if (subject.kind === "order" && isTracked(subject.metadata)) return { guarded: true, tracked: true, staffOrder }
  if (options.mode === "off") return { guarded: false, reason: "mode_off" }
  if (subject.sales_channel_id && options.exemptSalesChannelIds.includes(subject.sales_channel_id)) {
    return { guarded: false, reason: "exempt_channel" }
  }
  // Only an order without a cart (an import, an OMS-created order): a checkout order inherits its
  // metadata from the shopper-editable cart, so a rule there would let a shopper exempt themselves.
  if (staffOrder && matchesExemptMetadata(subject.metadata, options.exemptMetadata)) {
    return { guarded: false, reason: "exempt_metadata" }
  }
  if (options.exemptPickup && subject.allPickup) return { guarded: false, reason: "pickup" }
  if (staffOrder && options.staffOrders === "exempt") return { guarded: false, reason: "staff_order_exempt" }
  if (subject.kind === "order" && installedAt && subject.created_at) {
    const created = new Date(subject.created_at)
    if (!Number.isNaN(created.getTime()) && created.getTime() < installedAt.getTime()) return { guarded: false, reason: "before_install" }
  }
  // Only an untracked order reaches here (a tracked one returned guarded above), whatever the mark says.
  if (subject.kind === "order" && validOffMark(subject.offMarks, subject)) return { guarded: false, reason: "placed_while_off" }
  return { guarded: true, tracked: false, staffOrder }
}
