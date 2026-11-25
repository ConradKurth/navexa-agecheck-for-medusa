import { defineRouteConfig } from "@medusajs/admin-sdk"
import { Alert, Badge, Button, Container, Heading, Text } from "@medusajs/ui"
import { useEffect, useState, type ReactNode } from "react"
import { PROBLEMS } from "../../../lib/copy"
import { errorBody, sdk } from "../../../lib/sdk"

type KeyInfo = {
  configured: boolean
  reachable: boolean
  livemode?: boolean
  scopes?: string[]
  originAllowed?: boolean
  minimumAge?: number
  displayName?: string
  organizationId?: string
}

type Status = {
  mode: string
  api_url: string
  return_url: string | null
  order_return_url: string | null
  keys: { start: KeyInfo; fulfillment: KeyInfo }
  webhook: { configured: boolean; last_received_at: string | null }
  link_block: string | null
  installed_at: string | null
  settings: Record<string, unknown>
  problems: string[]
}

const Row = ({ label, children }: { label: string; children: ReactNode }) => (
  <div className="grid grid-cols-[220px_1fr] gap-x-4 py-1">
    <Text size="small" className="text-ui-fg-subtle font-medium">
      {label}
    </Text>
    <Text size="small">{children}</Text>
  </div>
)

const KeyRows = ({ name, k }: { name: string; k: KeyInfo }) => (
  <div className="py-2">
    <Text size="small" weight="plus" className="mb-1">
      {name}
    </Text>
    <Row label="Configured">{k.configured ? "yes" : "no"}</Row>
    {k.configured && <Row label="AgeCheck answered">{k.reachable ? "yes" : "no"}</Row>}
    {k.reachable && (
      <>
        <Row label="Mode">{k.livemode ? <Badge color="green">live</Badge> : <Badge color="orange">test</Badge>}</Row>
        <Row label="Scopes">{(k.scopes ?? []).join(", ") || "none"}</Row>
        <Row label="Account">{k.organizationId || "unknown"}</Row>
        <Row label="Store name">{k.displayName || "not set"}</Row>
        <Row label="Minimum age">{k.minimumAge ?? "unknown"}</Row>
        <Row label="Return URL origin allowed">{k.originAllowed ? "yes" : "no"}</Row>
      </>
    )}
  </div>
)

// Settings > AgeCheck: a read-only status page. The plugin is configured in medusa-config.ts; this page
// shows what AgeCheck says about both keys and lists what is wrong. Secrets are never shown.
const AgeCheckSettingsPage = () => {
  const [status, setStatus] = useState<Status | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)

  const load = () => {
    setLoading(true)
    sdk.client
      .fetch<Status>("/admin/agecheck/status")
      .then((s) => {
        setStatus(s)
        setError(null)
      })
      .catch((e) => setError(errorBody(e)?.message ?? "Could not load the AgeCheck status."))
      .finally(() => setLoading(false))
  }

  useEffect(load, [])

  return (
    <Container className="divide-y p-0">
      <div className="flex items-center justify-between px-6 py-4">
        <Heading level="h1">AgeCheck</Heading>
        <Button variant="secondary" size="small" onClick={load} isLoading={loading}>
          Refresh
        </Button>
      </div>
      {error && (
        <div className="px-6 py-4">
          <Alert variant="error">{error}</Alert>
        </div>
      )}
      {status && (
        <>
          <div className="px-6 py-4">
            {status.problems.length === 0 ? (
              <Alert variant="success">No problems found.</Alert>
            ) : (
              <Alert variant="warning">
                <ul className="list-disc pl-4">
                  {status.problems.map((p) => (
                    <li key={p}>{PROBLEMS[p] ?? p}</li>
                  ))}
                </ul>
              </Alert>
            )}
          </div>
          <div className="px-6 py-4">
            <Row label="Mode">{status.mode}</Row>
            <Row label="AgeCheck URL">{status.api_url}</Row>
            <Row label="Checkout return URL">{status.return_url ?? "not set"}</Row>
            <Row label="Order return URL">{status.order_return_url ?? "not set"}</Row>
            <Row label="Webhook">
              {status.webhook.configured ? "configured" : "not configured"}
              {status.webhook.last_received_at ? `; last received ${new Date(status.webhook.last_received_at).toLocaleString()}` : ""}
            </Row>
            <Row label="Installed">{status.installed_at ? new Date(status.installed_at).toLocaleString() : "unknown"}</Row>
            {Object.entries(status.settings).map(([k, v]) => (
              <Row key={k} label={k.replace(/_/g, " ")}>
                {Array.isArray(v) ? v.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join(", ") || "none" : String(v)}
              </Row>
            ))}
          </div>
          <div className="px-6 py-4">
            <KeyRows name="Start key (shopper calls)" k={status.keys.start} />
            <KeyRows name="Fulfilment key (checkout re-read, release, shipments)" k={status.keys.fulfillment} />
          </div>
        </>
      )}
    </Container>
  )
}

export const config = defineRouteConfig({
  label: "AgeCheck",
})

export default AgeCheckSettingsPage
