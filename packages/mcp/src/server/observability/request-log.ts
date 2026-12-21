import { AsyncLocalStorage } from "node:async_hooks"
import { RpcError_Code } from "@inline-chat/protocol/core"
import { mcpProcessIdentity } from "../process-diagnostics"

/**
 * One structured `mcp.request` line per MCP HTTP request: what was asked, for
 * which connection, how it ended, and where the time went (introspection vs
 * Inline RPCs). Values are closed classifications, ids and numbers only: never
 * tokens, arguments, message content or error messages. Key names avoid the
 * words Sentry scrubs (auth, token).
 */
export type McpRequestLine = {
  event: "mcp.request"
  path: string
  httpMethod: string
  /** `Mcp-Method` header (stateless protocol) or `tools/call` when a tool ran. */
  mcpMethod: string | null
  tool: string | null
  status: number
  outcome: "ok" | "error"
  /** Why the request failed: a closed, lowercase code (see sanitizeKind). */
  errorKind: string | null
  grantId: string | null
  clientId: string | null
  app: string | null
  mcpClient: string | null
  durationMs: number
  introspectMs: number | null
  introspectStatus: number | null
  rpcCount: number
  /** Summed RPC wall time; can exceed durationMs when RPCs overlap. */
  rpcMs: number
  /** First RPC failure, if any, even when the tool recovered from it. */
  rpcError: string | null
  revision: string | null
}

type RequestTrace = {
  startedAt: number
  mcpMethod: string | null
  tool: string | null
  errorKind: string | null
  grantId: string | null
  clientId: string | null
  app: string | null
  mcpClient: string | null
  introspectMs: number | null
  introspectStatus: number | null
  rpcCount: number
  rpcMs: number
  rpcError: string | null
}

const scope = new AsyncLocalStorage<RequestTrace>()

const KIND_PATTERN = /^[a-z0-9_:./-]{1,64}$/i

/** Only short identifier-like values leave as kinds; anything else is "other". */
export function sanitizeKind(value: unknown): string | null {
  if (typeof value !== "string" || value.length === 0) return null
  return KIND_PATTERN.test(value) ? value : "other"
}

function headerMethod(req: Request): string | null {
  const value = req.headers.get("mcp-method")?.trim()
  return value ? sanitizeKind(value) : null
}

/**
 * Closed classification of a failure inside an MCP request, so a gateway 502
 * from the Inline API reads differently from a revoked token or a bad input.
 * Matches the SDK's errors by name and code rather than by class, so it never
 * depends on (or throws through) the SDK module, and never reads messages.
 */
export function classifyMcpFailure(error: unknown): string {
  try {
    if (!(error instanceof Error)) return "unexpected"
    if (error.name.startsWith("ProtocolClientError:")) {
      const { code, rpcCode } = error as Error & { code?: unknown; rpcCode?: unknown }
      switch (code) {
        case "rpc-error": {
          const name = typeof rpcCode === "number" ? RpcError_Code[rpcCode] : undefined
          return `rpc_error:${sanitizeKind(name) ?? "unknown"}`
        }
        case "timeout":
          return "rpc_timeout"
        case "not-connected":
          return "rpc_unavailable"
        case "commit-outcome-unknown":
          return "rpc_commit_unknown"
        default:
          return sanitizeKind(typeof code === "string" ? `rpc_${code.replace(/-/g, "_")}` : null) ?? "rpc_other"
      }
    }
    if (error.name === "InlineSdkAuthenticationError") return "inline_unauthenticated"
    if (error.name === "AbortError" || error.name === "TimeoutError") return "aborted"
    return "unexpected"
  } catch {
    return "unexpected"
  }
}

const current = (): RequestTrace | undefined => scope.getStore()

export const RequestLog = {
  noteGrant(grant: { id: string; clientId: string; viaApp?: string | null }): void {
    const trace = current()
    if (!trace) return
    trace.grantId = grant.id
    trace.clientId = grant.clientId
    trace.app = grant.viaApp ?? null
  },
  noteIntrospection(durationMs: number, status: number | null): void {
    const trace = current()
    if (!trace) return
    trace.introspectMs = Math.round(durationMs)
    trace.introspectStatus = status
  },
  /** The request's failure; the first one noted wins. */
  noteError(kind: unknown): void {
    const trace = current()
    if (!trace || trace.errorKind) return
    trace.errorKind = sanitizeKind(kind)
  },
  noteTool(name: string, mcpClient: string | null): void {
    const trace = current()
    if (!trace) return
    trace.tool = sanitizeKind(name)
    trace.mcpMethod ??= "tools/call"
    trace.mcpClient ??= mcpClient
  },
  noteRpc(durationMs: number, failure?: string): void {
    const trace = current()
    if (!trace) return
    trace.rpcCount += 1
    trace.rpcMs += durationMs
    if (failure) trace.rpcError ??= failure
  },
}

export type RequestLogWriter = (line: McpRequestLine) => void

let sink: RequestLogWriter | null = null

/** A second destination for request lines (Sentry Logs when configured). */
export function setRequestLogSink(next: RequestLogWriter | null): void {
  sink = next
}

const defaultWriter: RequestLogWriter = (line) => {
  console.info(JSON.stringify(line))
  try {
    sink?.(line)
  } catch { /* A sink failure never changes the response. */ }
}

/**
 * Runs one MCP HTTP request inside a trace and writes its line when the
 * response is complete: immediately for JSON, or when an SSE body ends or is
 * cancelled, so tool time on streamed legacy responses is included.
 */
export async function traceMcpRequest(
  req: Request,
  path: string,
  handle: () => Promise<Response>,
  write: RequestLogWriter = defaultWriter,
): Promise<Response> {
  const trace: RequestTrace = {
    startedAt: performance.now(),
    mcpMethod: headerMethod(req),
    tool: null,
    errorKind: null,
    grantId: null,
    clientId: null,
    app: null,
    mcpClient: null,
    introspectMs: null,
    introspectStatus: null,
    rpcCount: 0,
    rpcMs: 0,
    rpcError: null,
  }
  let emitted = false
  const emit = (status: number) => {
    if (emitted) return
    emitted = true
    const errorKind = trace.errorKind ?? (status >= 400 ? `http_${status}` : null)
    try {
      write({
        event: "mcp.request",
        path,
        httpMethod: req.method,
        mcpMethod: trace.mcpMethod,
        tool: trace.tool,
        status,
        outcome: errorKind ? "error" : "ok",
        errorKind,
        grantId: trace.grantId,
        clientId: trace.clientId,
        app: trace.app,
        mcpClient: trace.mcpClient,
        durationMs: Math.round(performance.now() - trace.startedAt),
        introspectMs: trace.introspectMs,
        introspectStatus: trace.introspectStatus,
        rpcCount: trace.rpcCount,
        rpcMs: Math.round(trace.rpcMs),
        rpcError: trace.rpcError,
        revision: mcpProcessIdentity().revision,
      })
    } catch { /* Logging never changes the response. */ }
  }

  let response: Response
  try {
    response = await scope.run(trace, handle)
  } catch (error) {
    trace.errorKind ??= "mcp_internal_error"
    emit(500)
    throw error
  }

  const body = response.body
  if (!body || !response.headers.get("content-type")?.includes("text/event-stream")) {
    emit(response.status)
    return response
  }

  const status = response.status
  const reader = body.getReader()
  const tracked = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read()
        if (done) {
          controller.close()
          emit(status)
        } else {
          controller.enqueue(value)
        }
      } catch (error) {
        trace.errorKind ??= "stream_error"
        controller.error(error)
        emit(status)
      }
    },
    async cancel(reason) {
      emit(status)
      await reader.cancel(reason)
    },
  })
  return new Response(tracked, { status, statusText: response.statusText, headers: response.headers })
}
