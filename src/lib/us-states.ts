// USPS codes for the regions AgeCheck accepts (the states, DC, the territories and the armed forces
// regions). Medusa stores `province` free-form: the Next.js starter sends ISO 3166-2 subdivisions
// ("us-ca"), other storefronts the USPS code ("CA"), imports the full name ("California").

const NAME_TO_CODE: Record<string, string> = {
  alabama: "AL",
  alaska: "AK",
  arizona: "AZ",
  arkansas: "AR",
  california: "CA",
  colorado: "CO",
  connecticut: "CT",
  delaware: "DE",
  "district of columbia": "DC",
  florida: "FL",
  georgia: "GA",
  hawaii: "HI",
  idaho: "ID",
  illinois: "IL",
  indiana: "IN",
  iowa: "IA",
  kansas: "KS",
  kentucky: "KY",
  louisiana: "LA",
  maine: "ME",
  maryland: "MD",
  massachusetts: "MA",
  michigan: "MI",
  minnesota: "MN",
  mississippi: "MS",
  missouri: "MO",
  montana: "MT",
  nebraska: "NE",
  nevada: "NV",
  "new hampshire": "NH",
  "new jersey": "NJ",
  "new mexico": "NM",
  "new york": "NY",
  "north carolina": "NC",
  "north dakota": "ND",
  ohio: "OH",
  oklahoma: "OK",
  oregon: "OR",
  pennsylvania: "PA",
  "rhode island": "RI",
  "south carolina": "SC",
  "south dakota": "SD",
  tennessee: "TN",
  texas: "TX",
  utah: "UT",
  vermont: "VT",
  virginia: "VA",
  washington: "WA",
  "west virginia": "WV",
  wisconsin: "WI",
  wyoming: "WY",
  "puerto rico": "PR",
  "us virgin islands": "VI",
  "u.s. virgin islands": "VI",
  "virgin islands": "VI",
  guam: "GU",
  "american samoa": "AS",
  "northern mariana islands": "MP",
  "united states minor outlying islands": "UM",
  "armed forces americas": "AA",
  "armed forces europe": "AE",
  "armed forces pacific": "AP",
}

const VALID_CODES = new Set(Object.values(NAME_TO_CODE))

/**
 * A Medusa `province` as a USPS code: a valid code (any case, with or without the ISO "us-"
 * prefix) or a full name; null when unrecognized (the caller then keeps the value as typed).
 */
export function toUspsStateCode(province: string | null | undefined): string | null {
  const trimmed = (province ?? "").trim().replace(/^us-/i, "")
  if (!trimmed) return null
  const upper = trimmed.toUpperCase()
  if (upper.length === 2 && VALID_CODES.has(upper)) return upper
  const key = trimmed.toLowerCase().replace(/\s+/g, " ")
  return Object.prototype.hasOwnProperty.call(NAME_TO_CODE, key) ? NAME_TO_CODE[key] : null
}
