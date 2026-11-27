import { defineWidgetConfig } from "@medusajs/admin-sdk"
import { Alert, Button, Container, Heading, StatusBadge, Text } from "@medusajs/ui"
import { useEffect, useState, type ReactNode } from "react"
import {
  LINK,
  LINK_ASKS_AGAIN,
  REASON,
  SHIPPED_UNTRACKED_ORDER,
  SHIPPED_UNTRACKED_ORDER_DETAIL,
  STAFF_ORDER_WARNING,
  STATUS,
  UNTRACKED_ORDER,
  UNTRACKED_ORDER_DETAIL,
} from "../lib/copy"
import { errorBody, sdk } from "../lib/sdk"

type AgeCheckSummary = {
  mode: string
  guarded: boolean
  exempt_reason: string | null
  status: string | null
  reason: string | null
  verification_id: string | null
  bound_by: string | null
  cleared_at: string | null
  replayed_at: string | null
  hold_stale_at: string | null
  sweep_expired_at: string | null
  shipped_uncleared_at: string | null
  denial: string | null
  link: { state: string | null; expires_at: string | null; sent_at: string | null; can_resend: boolean; asks_again?: boolean }
  retry: { allowed: boolean; refusal: string | null }
  /** 0.1.1: a guarded order with no AgeCheck state (absent from a 0.1.0 server). */
  untracked?: boolean
  /** 0.1.1: an untracked order that shipped in full before anything checked it (Retry is refused). */
  shipped_untracked?: boolean
}

type Answer = { agecheck: AgeCheckSummary | null; unverified_staff_order?: boolean; test_mode?: boolean | null }

const when = (iso: string | null) => (iso ? new Date(iso).toLocaleString() : null)

const Line = ({ label, children }: { label: string; children: ReactNode }) => (
  <Text size="small" className="text-ui-fg-subtle">
    <span className="font-medium">{label}: </span>
    {children}
  </Text>
)

// The order's AgeCheck state (port of Zavro's order-agecheck widget): status, reason, verification,
// the emailed link with Resend, Retry clearance for an order parked for review (only AgeCheck's answer
// can clear it), and what happened to a denied order. Exempt orders show nothing; a staff order the
// merchant exempted shows a warning, never a block; a guarded order AgeCheck never checked (placed
// while checks were off, say) is held like any other and asks for Retry clearance, unless it shipped
// in full already (then it says so, and offers no Retry).
const OrderAgeCheckWidget = ({ data }: { data: { id?: string; order?: { id: string } } }) => {
  const orderId = data?.id ?? data?.order?.id ?? ""
  const [answer, setAnswer] = useState<Answer | null>(null)
  const [loadError, setLoadError] = useState(false)
  const [busy, setBusy] = useState<"retry" | "link" | null>(null)
  const [message, setMessage] = useState<string | null>(null)

  const load = () =>
    sdk.client
      .fetch<Answer>(`/admin/orders/${orderId}/agecheck`)
      .then((a) => {
        setAnswer(a)
        setLoadError(false)
      })
      .catch(() => setLoadError(true))

  useEffect(() => {
    if (orderId) load()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [orderId])

  const act = async (kind: "retry" | "link") => {
    setBusy(kind)
    setMessage(null)
    try {
      const path = kind === "retry" ? "retry" : "send-link"
      const res = await sdk.client.fetch<{ agecheck: AgeCheckSummary | null; state?: string }>(`/admin/orders/${orderId}/agecheck/${path}`, {
        method: "POST",
        body: {},
      })
      setAnswer((a) => ({ ...(a ?? {}), agecheck: res.agecheck }))
      if (kind === "retry") setMessage(res.agecheck?.status === "cleared" ? "AgeCheck cleared the order." : "AgeCheck answered; the order is still held.")
      else setMessage(LINK[res.state ?? ""] ?? "Done.")
    } catch (e) {
      setMessage(errorBody(e)?.message ?? "The request failed.")
      await load()
    } finally {
      setBusy(null)
    }
  }

  if (loadError) {
    return (
      <Container>
        <Text size="small">Could not load the age verification state.</Text>
      </Container>
    )
  }
  const summary = answer?.agecheck ?? null
  if (!summary && answer?.unverified_staff_order) {
    return (
      <Container className="p-6">
        <div className="mb-3 flex items-center justify-between gap-2">
          <Heading level="h2">Age verification</Heading>
          <StatusBadge color="orange">Not verified</StatusBadge>
        </div>
        <Alert variant="warning">{STAFF_ORDER_WARNING}</Alert>
      </Container>
    )
  }
  if (!summary || !summary.guarded) return null

  const badge = summary.shipped_untracked ? ({ label: "Not verified", color: "orange" } as const) : STATUS[summary.status ?? ""]
  return (
    <Container className="p-6">
      <div className="mb-3 flex items-center justify-between gap-2">
        <Heading level="h2">Age verification</Heading>
        {badge && <StatusBadge color={badge.color}>{badge.label}</StatusBadge>}
      </div>

      {summary.untracked && (
        <Alert variant="warning" className="mb-3">
          <span className="font-medium">{UNTRACKED_ORDER}</span> {UNTRACKED_ORDER_DETAIL}
        </Alert>
      )}
      {summary.shipped_untracked && (
        <Alert variant="warning" className="mb-3">
          <span className="font-medium">{SHIPPED_UNTRACKED_ORDER}</span> {SHIPPED_UNTRACKED_ORDER_DETAIL}
        </Alert>
      )}

      {answer?.test_mode && (
        <Alert variant="warning" className="mb-3">
          TEST MODE: the fulfilment API key is a test key. A test-mode answer never ships an order.
        </Alert>
      )}

      <div className="space-y-1">
        {summary.reason && <Text size="small">{REASON[summary.reason] ?? summary.reason}</Text>}
        {summary.verification_id && (
          <Line label="Verification">
            <span className="font-mono">{summary.verification_id}</span>
            {summary.bound_by === "order" ? " (started after the order)" : ""}
          </Line>
        )}
        {summary.cleared_at && (
          <Line label="Cleared">
            {when(summary.cleared_at)}
            {summary.replayed_at ? " (AgeCheck had cleared it before; that answer was not recorded)" : ""}
          </Line>
        )}
        {summary.link.state && <Line label="Email link">{LINK[summary.link.state] ?? summary.link.state}</Line>}
        {summary.link.asks_again && <Text size="small" className="text-ui-fg-subtle">{LINK_ASKS_AGAIN}</Text>}
        {summary.link.expires_at && summary.link.state === "sent" && <Line label="Link works until">{when(summary.link.expires_at)}</Line>}
        {summary.hold_stale_at && summary.status !== "cleared" && <Line label="Waiting too long since">{when(summary.hold_stale_at)}</Line>}
        {summary.sweep_expired_at && summary.status !== "cleared" && (
          <Line label="AgeCheck stopped re-checking">{when(summary.sweep_expired_at)}</Line>
        )}
        {summary.shipped_uncleared_at && (
          <Alert variant="error" className="mt-2">
            Shipped while AgeCheck held it ({when(summary.shipped_uncleared_at)}). AgeCheck flags such shipments to its operators.
          </Alert>
        )}
      </div>

      <div className="mt-3 flex flex-wrap gap-2">
        {summary.retry.allowed && (
          <Button variant="secondary" size="small" onClick={() => act("retry")} isLoading={busy === "retry"} disabled={!!busy}>
            Retry clearance
          </Button>
        )}
        {summary.link.can_resend && (
          <Button variant="secondary" size="small" onClick={() => act("link")} isLoading={busy === "link"} disabled={!!busy}>
            Resend verification email
          </Button>
        )}
      </div>
      {summary.retry.allowed && (
        <Text size="small" className="text-ui-fg-subtle mt-1">
          Retry asks AgeCheck again. Only AgeCheck's answer can clear the order; an override is made in the Navexa AgeCheck dashboard.
        </Text>
      )}

      {summary.status === "denied" && summary.denial === "canceled" && (
        <Text size="small" className="mt-3">
          AgeCheck denied this order, so it was canceled: the payment was voided or refunded.
        </Text>
      )}
      {summary.status === "denied" && summary.denial !== "canceled" && !summary.retry.allowed && summary.retry.refusal !== "order_canceled" && (
        <Text size="small" className="mt-3">
          AgeCheck denied this order, so it stays held and will not ship.
          {summary.denial === "cancel_failed" ? " The automatic cancel failed: " : " "}
          To cancel it, use Cancel in this order's menu; cancelling refunds or voids the payment.
        </Text>
      )}

      <div role="status" aria-live="polite">
        {message && (
          <Text size="small" className="mt-2">
            {message}
          </Text>
        )}
      </div>
    </Container>
  )
}

export const config = defineWidgetConfig({
  zone: "order.details.side.after",
})

export default OrderAgeCheckWidget
