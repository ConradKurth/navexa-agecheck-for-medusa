// agecheck.v1.VerificationService wire types, hand-written from the tax repo's
// proto/agecheck/v1/verification.proto (tax main 655bab38). Connect JSON: lowerCamelCase field names,
// enums by name, zero values omitted (so an UNSPECIFIED enum, a false bool or an empty string arrives
// as an absent field).

export type Address = {
  line1: string
  line2?: string
  city: string
  /** State, province or region. */
  region: string
  postalCode: string
  /** ISO 3166-1 alpha-2. */
  country: string
}

/**
 * The person to verify. AgeCheck stores it encrypted and never returns it. Which fields are needed
 * depends on the organization's pass policy; this plugin never sends a date of birth (the shopper
 * types it on AgeCheck's own page).
 */
export type Identity = {
  name?: string
  /** YYYY-MM-DD. Never sent by this plugin. */
  dob?: string
  residentialAddress?: Address
  email?: string
  phone?: string
}

export type VerificationStatus =
  | "VERIFICATION_STATUS_UNSPECIFIED"
  | "VERIFICATION_STATUS_CREATED"
  | "VERIFICATION_STATUS_DB_CHECKING"
  | "VERIFICATION_STATUS_PASSED"
  | "VERIFICATION_STATUS_NEEDS_DOC"
  | "VERIFICATION_STATUS_DOC_PENDING"
  | "VERIFICATION_STATUS_HELD"
  | "VERIFICATION_STATUS_FAILED"
  | "VERIFICATION_STATUS_AWAITING_IDENTITY"

export type PassClass =
  | "PASS_CLASS_UNSPECIFIED"
  | "PASS_CLASS_DB_VERIFIED"
  | "PASS_CLASS_DB_UNATTESTED"
  | "PASS_CLASS_DOC_ONLY"
  | "PASS_CLASS_MERCHANT_OVERRIDE"
  | "PASS_CLASS_DATA_VERIFIED"
  | "PASS_CLASS_REUSED"

/** Pass classes GetClearance never clears (a DB_UNATTESTED pass answers HOLD unattested). */
export const NON_CLEARING_PASS_CLASSES: ReadonlySet<string> = new Set(["PASS_CLASS_UNSPECIFIED", "PASS_CLASS_DB_UNATTESTED"])

/** Statuses that wait on the shopper at the hosted page (CreateHostedSession and links serve them). */
export const HOSTED_STATUSES: ReadonlySet<string> = new Set([
  "VERIFICATION_STATUS_NEEDS_DOC",
  "VERIFICATION_STATUS_DOC_PENDING",
  "VERIFICATION_STATUS_AWAITING_IDENTITY",
])

export type ClearanceDecision =
  | "CLEARANCE_DECISION_UNSPECIFIED"
  | "CLEARANCE_DECISION_CLEARED"
  | "CLEARANCE_DECISION_HOLD"
  | "CLEARANCE_DECISION_DENIED"

export type DocumentNameCheck = "DOCUMENT_NAME_CHECK_UNSPECIFIED" | "DOCUMENT_NAME_CHECK_REQUIRED" | "DOCUMENT_NAME_CHECK_NONE"

/** One verification. Carries no identity or address data. */
export type Verification = {
  id: string
  status: VerificationStatus
  /** Set only when status is PASSED. */
  passClass?: PassClass
  /** Empty until an order is bound. */
  orderExternalId?: string
  createdAt?: string
  decidedAt?: string
  /** Only on a CreateVerification answer waiting on the shopper; good for 30 minutes. */
  hostedUrl?: string
  /** False (so absent) for a test-mode verification, made with a test API key. */
  livemode?: boolean
  /**
   * Brief amendment A8 (not in the engine yet, tax main 655bab38): until when a pass may still be
   * cleared. When present it replaces the plugin's own 24-hour freshness rule.
   */
  clearableUntil?: string
}

export type CreateVerificationRequest = {
  idempotencyKey: string
  identity?: Identity
  /** Required with shipTo, and allowed only with it. */
  orderExternalId?: string
  shipTo?: Address
  returnUrl?: string
  documentNameCheck?: DocumentNameCheck
  /** Only without orderExternalId; required with document_name_check NONE. */
  intendedShipTo?: Address
  /** An account id of a customer the store authenticated; never contact details. */
  customerRef?: string
}

export type AttachOrderRequest = {
  idempotencyKey: string
  verificationId: string
  orderExternalId: string
  shipTo: Address
}

/** Consumes the clearance: every answer is replayed under its key, so poll with a fresh key. */
export type GetClearanceRequest = {
  idempotencyKey: string
  orderExternalId: string
  shipTo: Address
}

export type GetClearanceResponse = {
  decision: ClearanceDecision
  /** Empty when no verification is bound to the order. */
  verificationId?: string
  /** verified | pending | unattested | not_verified | replayed | ship_to_mismatch | no_verification. */
  reason?: string
  /** False (absent) when decided in test mode: ship only on CLEARED with livemode true. */
  livemode?: boolean
}

export type PeekClearanceResponse = GetClearanceResponse & { consumed?: boolean; consumedAt?: string }

export type CreateHostedSessionResponse = { hostedUrl: string; expiresAt?: string }

export type SendVerificationLinkRequest = { idempotencyKey: string; verificationId: string; returnUrl?: string }
export type SendVerificationLinkResponse = { linkId?: string; expiresAt?: string; emailQueued?: boolean }

export type GetIntegrationInfoResponse = {
  livemode: boolean
  scopes: string[]
  originAllowed: boolean
  minimumAge: number
  displayName: string
  organizationId: string
}

/** Connect error codes, as sent in the error body's `code`. */
export type ConnectCode =
  | "canceled"
  | "unknown"
  | "invalid_argument"
  | "deadline_exceeded"
  | "not_found"
  | "already_exists"
  | "permission_denied"
  | "resource_exhausted"
  | "failed_precondition"
  | "aborted"
  | "out_of_range"
  | "unimplemented"
  | "internal"
  | "unavailable"
  | "data_loss"
  | "unauthenticated"

/**
 * The hold contract an external OMS or 3PL reads (`metadata.agecheck_status`): anything but exactly
 * "cleared" is held. Unchanged from Zavro, because Navexa's forecasting sync reads these values.
 */
export type AgeCheckHoldStatus = "held" | "pending" | "denied" | "cleared"

/** Every AgeCheck order and cart metadata key starts with this; only the plugin writes them. */
export const AGECHECK_METADATA_PREFIX = "agecheck_"

export const AGECHECK_STATUS_KEY = "agecheck_status"
export const AGECHECK_VERIFICATION_ID_KEY = "agecheck_verification_id"

/** Order metadata keys (names unchanged from Zavro's enforce track, plus the plugin's new ones). */
export const KEYS = {
  status: AGECHECK_STATUS_KEY,
  verificationId: AGECHECK_VERIFICATION_ID_KEY,
  /** The pending GetClearance idempotency key (see release.ts). */
  clearanceKey: "agecheck_clearance_key",
  reason: "agecheck_reason",
  attachedAt: "agecheck_attached_at",
  clearedAt: "agecheck_cleared_at",
  /** Set with clearedAt when the clearance was released on a DENIED replayed answer. */
  replayedAt: "agecheck_replayed_at",
  holdStaleAt: "agecheck_hold_stale_at",
  /** When AgeCheck acknowledged the order's ReportShipment; set once. */
  shipmentReportedAt: "agecheck_shipment_reported_at",
  retriedBy: "agecheck_retried_by",
  retriedAt: "agecheck_retried_at",
  sweepExpiredAt: "agecheck_sweep_expired_at",
  /** "checkout" (a pre-payment pass attached) or "order" (an order-bound verification). */
  boundBy: "agecheck_bound_by",
  /** Order-bound create attempt counter (a rejected create needs a new idempotency key). */
  createAttempt: "agecheck_create_attempt",
  linkState: "agecheck_link_state",
  linkId: "agecheck_link_id",
  linkExpiresAt: "agecheck_link_expires_at",
  linkKey: "agecheck_link_key",
  linkSentAt: "agecheck_link_sent_at",
  shippedUnclearedAt: "agecheck_shipped_uncleared_at",
  /** What the denied-orders policy did: "canceled", "cancel_failed" or "held". */
  denial: "agecheck_denial",
} as const

export type AgeCheckOrderKey = (typeof KEYS)[keyof typeof KEYS]
