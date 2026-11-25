// The admin status page's read: both keys' GetIntegrationInfo and the configuration problems the
// Woo plugin's settings screen reports (Settings.php style). Secrets are never returned.
import type { AgeCheckDeps, KeyKind } from "./deps"
import { NAVEXA_AGECHECK_MODULE } from "./deps"
import { storeBlock } from "./links"
import type { GetIntegrationInfoResponse } from "./types"

type Container = { resolve: (key: string) => any }

export const LAST_WEBHOOK_SETTING = "last_webhook_at"

export type KeyStatus = { configured: boolean; reachable: boolean; info: GetIntegrationInfoResponse | null }

export type StatusProblem =
  | "start_key_missing"
  | "fulfillment_key_missing"
  | "start_key_unreachable"
  | "fulfillment_key_unreachable"
  | "start_key_has_clearance"
  | "start_key_lacks_verify"
  | "fulfillment_key_lacks_scopes"
  | "keys_different_orgs"
  | "keys_different_modes"
  | "return_origin_not_allowed"
  | "test_mode"
  | "no_webhook_secret"
  | "links_blocked"

export function statusProblems(args: {
  start: KeyStatus
  fulfillment: KeyStatus
  webhookSecret: boolean
  mode: string
  linkBlock: string
}): StatusProblem[] {
  const { start, fulfillment } = args
  const p: StatusProblem[] = []
  if (!start.configured) p.push("start_key_missing")
  else if (!start.info) p.push("start_key_unreachable")
  if (!fulfillment.configured) p.push("fulfillment_key_missing")
  else if (!fulfillment.info) p.push("fulfillment_key_unreachable")
  const s = start.info
  const f = fulfillment.info
  if (s && s.scopes.includes("agecheck:clearance")) p.push("start_key_has_clearance")
  if (s && !s.scopes.includes("agecheck:verify")) p.push("start_key_lacks_verify")
  if (f && !(f.scopes.includes("agecheck:verify") && f.scopes.includes("agecheck:clearance"))) p.push("fulfillment_key_lacks_scopes")
  if (s && f && s.organizationId && f.organizationId && s.organizationId !== f.organizationId) p.push("keys_different_orgs")
  if (s && f && s.livemode !== f.livemode) p.push("keys_different_modes")
  if ((s && !s.originAllowed) || (f && !f.originAllowed)) p.push("return_origin_not_allowed")
  if ((s && !s.livemode) || (f && !f.livemode)) p.push("test_mode")
  if (!args.webhookSecret) p.push("no_webhook_secret")
  if (args.linkBlock) p.push("links_blocked")
  return p
}

export async function agecheckStatus(container: Container, deps: AgeCheckDeps) {
  const service = container.resolve(NAVEXA_AGECHECK_MODULE)
  const read = async (kind: KeyKind): Promise<KeyStatus> => {
    const configured = !!deps.client(kind)
    const info = configured ? await service.getIntegrationInfo(kind, { fresh: true }) : null
    return { configured, reachable: !!info, info }
  }
  const [start, fulfillment] = await Promise.all([read("start"), read("fulfillment")])
  const o = deps.options
  const linkBlock = await storeBlock(deps)
  let lastWebhookAt: string | null = null
  try {
    lastWebhookAt = await deps.settings.get(LAST_WEBHOOK_SETTING)
  } catch {
    lastWebhookAt = null
  }
  const installedAt = await deps.installedAt()
  return {
    v: 1,
    mode: o.mode,
    api_url: o.apiUrl,
    return_url: o.returnUrl || null,
    order_return_url: o.orderReturnUrl || null,
    keys: {
      start: { configured: start.configured, reachable: start.reachable, ...(start.info ?? {}) },
      fulfillment: { configured: fulfillment.configured, reachable: fulfillment.reachable, ...(fulfillment.info ?? {}) },
    },
    webhook: { configured: !!o.webhookSecret, last_received_at: lastWebhookAt },
    link_block: linkBlock || null,
    installed_at: installedAt ? installedAt.toISOString() : null,
    settings: {
      exempt_sales_channel_ids: o.exemptSalesChannelIds,
      exempt_metadata: o.exemptMetadata,
      staff_orders: o.staffOrders,
      exempt_pickup: o.exemptPickup,
      denied_orders: o.deniedOrders,
      hold_capture: o.holdCapture,
      email_links: o.emailLinks,
      emit_order_updated: o.emitOrderUpdated,
      allow_test_key: o.allowTestKey,
      allow_test_release: o.allowTestRelease,
    },
    problems: statusProblems({ start, fulfillment, webhookSecret: !!o.webhookSecret, mode: o.mode, linkBlock }),
  }
}
