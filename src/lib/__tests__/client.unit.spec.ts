import { AgeCheckError, createAgeCheckClient } from "../client"
import type { Identity } from "../types"

// Ported from Zavro lib/agecheck/__tests__/client.unit.spec.ts (main 8037201), plus the plugin's new RPCs.
// Connect unary JSON over fetch: one POST per RPC, Bearer key, lowerCamelCase body; transient codes
// retry with the identical body (same idempotency key), so a lost response replays, never re-runs.

const IDENTITY: Identity = {
  name: "Ada Lovelace",
  dob: "1990-04-01",
  residentialAddress: { line1: "12 Main St", city: "Springfield", region: "CA", postalCode: "90210", country: "US" },
  email: "a@b.com",
}
const SHIP_TO = IDENTITY.residentialAddress

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })

function client(responses: Array<Response | Error | ((init: RequestInit) => Promise<Response>)>, timeoutMs?: number) {
  const fetchMock = jest.fn(async (_url: string, init: RequestInit) => {
    const next = responses.shift()
    if (!next) throw new Error("no more responses")
    if (next instanceof Error) throw next
    if (typeof next === "function") return next(init)
    return next
  })
  const sleep = jest.fn(async () => {})
  const c = createAgeCheckClient({
    baseUrl: "https://agecheck.test/",
    apiKey: "txk_live",
    fetch: fetchMock as any,
    timeoutMs,
    retry: { sleep },
  })
  return { c, fetchMock, sleep }
}

describe("AgeCheck client", () => {
  it("POSTs CreateVerification as Connect JSON and normalizes the answer", async () => {
    const { c, fetchMock } = client([json(200, { verification: { id: "acv_1", status: "VERIFICATION_STATUS_PASSED", passClass: "PASS_CLASS_DB_VERIFIED" } })])
    const v = await c.createVerification({ idempotencyKey: "cv:cart_1:mac", identity: IDENTITY })
    expect(v).toEqual({ id: "acv_1", status: "VERIFICATION_STATUS_PASSED", passClass: "PASS_CLASS_DB_VERIFIED" })
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toBe("https://agecheck.test/agecheck.v1.VerificationService/CreateVerification")
    expect(init.method).toBe("POST")
    expect(init.headers).toMatchObject({
      "Content-Type": "application/json",
      "Connect-Protocol-Version": "1",
      Authorization: "Bearer txk_live",
    })
    expect(JSON.parse(init.body as string)).toEqual({ idempotencyKey: "cv:cart_1:mac", identity: IDENTITY })
  })

  it("fills an omitted (zero-value) status as UNSPECIFIED", async () => {
    const { c } = client([json(200, { verification: { id: "acv_1" } })])
    expect((await c.getVerification("acv_1")).status).toBe("VERIFICATION_STATUS_UNSPECIFIED")
  })

  it.each([
    ["GetVerification", (c: any) => c.getVerification("acv_1"), { id: "acv_1" }],
    [
      "AttachOrder",
      (c: any) => c.attachOrder({ idempotencyKey: "ao:order_1", verificationId: "acv_1", orderExternalId: "order_1", shipTo: SHIP_TO }),
      { idempotencyKey: "ao:order_1", verificationId: "acv_1", orderExternalId: "order_1", shipTo: SHIP_TO },
    ],
    [
      "GetClearance",
      (c: any) => c.getClearance({ idempotencyKey: "clr:order_1:placed", orderExternalId: "order_1", shipTo: SHIP_TO }),
      { idempotencyKey: "clr:order_1:placed", orderExternalId: "order_1", shipTo: SHIP_TO },
    ],
    [
      "ReportShipment",
      (c: any) => c.reportShipment("order_1", new Date("2026-10-27T12:00:00Z")),
      { orderExternalId: "order_1", shippedAt: "2026-10-27T12:00:00.000Z" },
    ],
    ["CreateHostedSession", (c: any) => c.createHostedSession("acv_1"), { verificationId: "acv_1" }],
    [
      "CreateHostedSession",
      (c: any) => c.createHostedSession("acv_1", "https://shop.test/checkout?age_check=return"),
      { verificationId: "acv_1", returnUrl: "https://shop.test/checkout?age_check=return" },
    ],
  ])("%s goes to its own procedure with its fields", async (rpc, invoke, body) => {
    const { c, fetchMock } = client([json(200, { verification: { id: "acv_1", status: "VERIFICATION_STATUS_HELD" }, decision: "CLEARANCE_DECISION_HOLD", hostedUrl: "https://h" })])
    await invoke(c)
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toBe(`https://agecheck.test/agecheck.v1.VerificationService/${rpc}`)
    expect(JSON.parse(init.body as string)).toEqual(body)
  })

  it("reads GetClearance and CreateHostedSession answers, defaulting omitted fields", async () => {
    const { c } = client([
      json(200, { decision: "CLEARANCE_DECISION_CLEARED", verificationId: "acv_1", reason: "verified" }),
      json(200, {}),
      json(200, {}),
    ])
    expect(await c.getClearance({ idempotencyKey: "k", orderExternalId: "o", shipTo: SHIP_TO })).toEqual({
      decision: "CLEARANCE_DECISION_CLEARED",
      verificationId: "acv_1",
      reason: "verified",
    })
    expect((await c.getClearance({ idempotencyKey: "k2", orderExternalId: "o", shipTo: SHIP_TO })).decision).toBe(
      "CLEARANCE_DECISION_UNSPECIFIED"
    )
    expect(await c.createHostedSession("acv_1")).toEqual({ hostedUrl: "" })
  })

  it("maps a Connect error body to a typed error and does not retry a permanent code", async () => {
    const { c, fetchMock } = client([json(400, { code: "failed_precondition", message: "verification is bound already" })])
    const err = await c.attachOrder({ idempotencyKey: "ao:o", verificationId: "acv_1", orderExternalId: "o", shipTo: SHIP_TO }).catch((e) => e)
    expect(err).toBeInstanceOf(AgeCheckError)
    expect(err).toMatchObject({ code: "failed_precondition", httpStatus: 400 })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it.each(["unavailable", "aborted", "resource_exhausted"])("retries %s with the identical body (same idempotency key)", async (code) => {
    const { c, fetchMock, sleep } = client([
      json(503, { code, message: "x" }),
      json(503, { code, message: "x" }),
      json(200, { verification: { id: "acv_1", status: "VERIFICATION_STATUS_HELD" } }),
    ])
    const v = await c.createVerification({ idempotencyKey: "cv:cart_1:mac", identity: IDENTITY })
    expect(v.id).toBe("acv_1")
    expect(fetchMock).toHaveBeenCalledTimes(3)
    const bodies = fetchMock.mock.calls.map((call: any) => call[1].body)
    expect(new Set(bodies).size).toBe(1)
    expect(JSON.parse(bodies[0]).idempotencyKey).toBe("cv:cart_1:mac")
    expect(sleep).toHaveBeenCalledTimes(2)
  })

  it("gives up after three attempts with the last error", async () => {
    const { c, fetchMock } = client([
      json(503, { code: "unavailable", message: "a" }),
      json(503, { code: "unavailable", message: "b" }),
      json(503, { code: "unavailable", message: "c" }),
    ])
    const err = await c.getVerification("acv_1").catch((e) => e)
    expect(err).toMatchObject({ code: "unavailable", message: "agecheck GetVerification: c" })
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it("treats a network failure as unavailable (retried) and a proxy 502 without a body as unavailable", async () => {
    const { c, fetchMock } = client([
      new TypeError("fetch failed"),
      new Response("<html>bad gateway</html>", { status: 502 }),
      json(200, { verification: { id: "acv_1", status: "VERIFICATION_STATUS_PASSED" } }),
    ])
    expect((await c.getVerification("acv_1")).status).toBe("VERIFICATION_STATUS_PASSED")
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it("times out as deadline_exceeded, without retrying", async () => {
    const hang = (init: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init.signal!.addEventListener("abort", () => reject(init.signal!.reason))
      })
    const { c, fetchMock } = client([hang, hang, hang], 20)
    const err = await c.createVerification({ idempotencyKey: "cv:x", identity: IDENTITY }).catch((e) => e)
    expect(err).toMatchObject({ code: "deadline_exceeded" })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  // release.ts names the scope AGECHECK_API_KEY lacks only for a GetClearance permission_denied.
  it("names the failed RPC on every error: a Connect body, a bare HTTP status and a transport failure", async () => {
    const shown = await client([json(403, { code: "permission_denied", message: "missing scope agecheck:clearance" })])
      .c.getClearance({ idempotencyKey: "clr:o:1", orderExternalId: "o", shipTo: SHIP_TO })
      .catch((e) => e)
    expect(shown).toMatchObject({ code: "permission_denied", httpStatus: 403, rpc: "GetClearance" })

    const bare = await client([new Response("forbidden", { status: 403 })]).c.attachOrder({
      idempotencyKey: "ao:o",
      verificationId: "acv_1",
      orderExternalId: "o",
      shipTo: SHIP_TO,
    }).catch((e) => e)
    expect(bare).toMatchObject({ code: "permission_denied", rpc: "AttachOrder" })

    const down = new TypeError("fetch failed")
    const lost = await client([down, down, down]).c.getClearance({ idempotencyKey: "clr:o:2", orderExternalId: "o", shipTo: SHIP_TO }).catch((e) => e)
    expect(lost).toMatchObject({ code: "unavailable", rpc: "GetClearance" })
  })

  it("never puts the request (the identity) in an error", async () => {
    const { c } = client([json(400, { code: "invalid_argument", message: "identity.dob: must be in the past" })])
    const err = await c.createVerification({ idempotencyKey: "cv:x", identity: IDENTITY }).catch((e) => e)
    for (const pii of ["Ada", "1990-04-01", "12 Main St", "a@b.com"]) expect(String(err.message)).not.toContain(pii)
  })
})

describe("AgeCheck client: the plugin's new RPCs", () => {
  it.each([
    [
      "SendVerificationLink",
      (c: any) => c.sendVerificationLink({ idempotencyKey: "vl:acv_1:r", verificationId: "acv_1", returnUrl: "https://shop.test/" }),
      { idempotencyKey: "vl:acv_1:r", verificationId: "acv_1", returnUrl: "https://shop.test/" },
    ],
    ["RevokeVerificationLinks", (c: any) => c.revokeVerificationLinks("rvl:acv_1:r", "acv_1"), { idempotencyKey: "rvl:acv_1:r", verificationId: "acv_1" }],
    ["PeekClearance", (c: any) => c.peekClearance("order_1", SHIP_TO), { orderExternalId: "order_1", shipTo: SHIP_TO }],
    ["GetIntegrationInfo", (c: any) => c.getIntegrationInfo("https://shop.test"), { origin: "https://shop.test" }],
    ["GetIntegrationInfo", (c: any) => c.getIntegrationInfo(), {}],
    ["ListVerifications", (c: any) => c.findByOrder("order_1"), { orderExternalId: "order_1", pageSize: 1 }],
  ])("%s goes to its own procedure with its fields", async (rpc, invoke, body) => {
    const { c, fetchMock } = client([json(200, {})])
    await invoke(c)
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toBe(`https://agecheck.test/agecheck.v1.VerificationService/${rpc}`)
    expect(JSON.parse(init.body as string)).toEqual(body)
  })

  it("reads GetIntegrationInfo with proto3 zero values filled in (a test key omits livemode)", async () => {
    const { c } = client([json(200, { scopes: ["agecheck:verify"], minimumAge: 18, organizationId: "org_1" }), json(200, {})])
    expect(await c.getIntegrationInfo()).toEqual({
      livemode: false,
      scopes: ["agecheck:verify"],
      originAllowed: false,
      minimumAge: 18,
      displayName: "",
      organizationId: "org_1",
    })
    expect((await c.getIntegrationInfo()).minimumAge).toBe(21)
  })

  it("keeps the engine's message text for sentinel matching (links off, ship_to_changed)", async () => {
    const { c } = client([json(400, { code: "failed_precondition", message: "agecheck: verification links are not enabled" })])
    const err = await c.sendVerificationLink({ idempotencyKey: "k", verificationId: "acv_1" }).catch((e) => e)
    expect(err).toMatchObject({ code: "failed_precondition", rpc: "SendVerificationLink", serverMessage: "agecheck: verification links are not enabled" })
  })

  it("reads an engine without the RPC (connect-go's plain 404) as unimplemented", async () => {
    const { c } = client([new Response("404 page not found\n", { status: 404 })])
    expect(await c.sendVerificationLink({ idempotencyKey: "k", verificationId: "acv_1" }).catch((e) => e)).toMatchObject({ code: "unimplemented" })
  })

  it("findByOrder answers null when no verification is bound", async () => {
    const { c } = client([json(200, {})])
    expect(await c.findByOrder("order_1")).toBeNull()
  })
})
