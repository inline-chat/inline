import type { ErrorEvent } from "@sentry/bun"
import { mcpProcessIdentity } from "../process-diagnostics"
import { classifyMcpFailure } from "./request-log"

/**
 * Unexpected failures go to Sentry when `SENTRY_DSN` is set; without it this is
 * a no-op. Events keep the exception type and our stack frames only: messages,
 * request data, breadcrumbs, users and extra context are dropped, because an
 * error message here can carry upstream text the MCP server must not export.
 */
type Reporter = (error: unknown, area: string) => void

let reporter: Reporter | null = null

export function reportUnexpected(error: unknown, area: string): void {
  try {
    reporter?.(error, area)
  } catch { /* Reporting never changes the response. */ }
}

const KEPT_CONTEXTS = new Set(["runtime", "os", "app"])

export function scrubSentryEvent(event: ErrorEvent): ErrorEvent {
  delete event.message
  delete event.request
  delete event.user
  delete event.extra
  delete event.breadcrumbs
  if (event.contexts) {
    for (const key of Object.keys(event.contexts)) if (!KEPT_CONTEXTS.has(key)) delete event.contexts[key]
  }
  for (const value of event.exception?.values ?? []) {
    delete value.value
    for (const frame of value.stacktrace?.frames ?? []) delete frame.vars
  }
  return event
}

export async function initSentry(env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  const dsn = env.SENTRY_DSN?.trim()
  if (!dsn) return false
  const Sentry = await import("@sentry/bun")
  Sentry.init({
    dsn,
    release: mcpProcessIdentity(env).revision ?? undefined,
    environment: env.NODE_ENV ?? "production",
    sendDefaultPii: false,
    tracesSampleRate: 0,
    beforeBreadcrumb: () => null,
    beforeSend: (event) => scrubSentryEvent(event),
  })
  reporter = (error, area) => {
    Sentry.captureException(error, { tags: { area, kind: classifyMcpFailure(error) } })
  }
  return true
}
