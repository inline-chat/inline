import { afterEach, describe, expect, it, vi } from "vitest"
import type { ErrorEvent } from "@sentry/bun"
import { RpcError_Code } from "@inline-chat/protocol/core"
import { InlineSdkAuthenticationError, ProtocolClientError } from "@inline-chat/realtime-sdk"
import { createApp } from "../app"
import { defaultConfig } from "../config"
import * as inlineApi from "../inline/inline-api"
import { MODERN_MCP_VERSION } from "../mcp/modern"
import { toolFailureKind } from "../mcp/server"
import { classifyMcpFailure, RequestLog, sanitizeKind, setRequestLogSink, traceMcpRequest, type McpRequestLine } from "./request-log"
import { keepRequestLog, requestLogAttributes, requestLogLevel, scrubSentryEvent } from "./sentry"

const BEARER = "oauth-secret-bearer"
const INLINE_TOKEN = "1:inline-secret-session"

function introspection() {
  return {
    active: true, grant_id: "grant-1", client_id: "client-1", scope: "messages:read spaces:read", aud: "http://localhost:8791",
    exp: Math.floor(Date.now() / 1000) + 3600, inline_user_id: "1", space_ids: ["10"],
    allow_dms: false, allow_home_threads: false, inline_token: INLINE_TOKEN, via_app: "agent",
  }
}

function toolCall(name: string): Request {
  return new Request("http://localhost/mcp/v2", {
    method: "POST",
    headers: {
      authorization: `Bearer ${BEARER}`, "content-type": "application/json", accept: "application/json, text/event-stream",
      "mcp-protocol-version": MODERN_MCP_VERSION, "mcp-method": "tools/call", "mcp-name": name,
    },
    body: JSON.stringify({
      jsonrpc: "2.0", id: 1, method: "tools/call",
      params: {
        name, arguments: { query: "private words" },
        _meta: {
          "io.modelcontextprotocol/protocolVersion": MODERN_MCP_VERSION,
          "io.modelcontextprotocol/clientCapabilities": {},
          "io.modelcontextprotocol/clientInfo": { name: "test-client", version: "1" },
        },
      },
    }),
  })
}

function fixtureApi(listSpaces: inlineApi.InlineApi["listSpaces"]): inlineApi.InlineApi {
  const unused = async (): Promise<never> => { throw new Error("Unexpected Inline operation") }
  return {
    close: vi.fn(async () => {}), getProfile: unused, listSpaces,
    searchPeople: unused, getEligibleChats: unused, resolveConversation: unused, getConversation: unused,
    messageContext: unused, getMessages: unused, recentMessages: unused, searchMessages: unused,
    unreadMessages: unused, createChat: unused, createSubthread: unused, forwardMessages: unused,
    uploadFile: unused, mentionOutsiders: unused, sendMessage: unused, sendMediaMessage: unused,
  }
}

function requestLines(log: { mock: { calls: unknown[][] } }): McpRequestLine[] {
  return log.mock.calls
    .map(([line]) => { try { return JSON.parse(String(line)) } catch { return null } })
    .filter((line): line is McpRequestLine => line?.event === "mcp.request")
}

const app = () => createApp({ issuer: "http://localhost:8791", oauthInternalSharedSecret: "test-secret" })

afterEach(() => vi.restoreAllMocks())

describe("mcp.request log line", () => {
  it("logs one line per tool call with connection, timing and no secrets or arguments", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json(introspection()))
    vi.spyOn(inlineApi, "createInlineApi").mockReturnValue(fixtureApi(vi.fn(async () => [])))
    const log = vi.spyOn(console, "info").mockImplementation(() => {})

    const response = await app().fetch(toolCall("spaces.list"))
    expect(response.status).toBe(200)

    const lines = requestLines(log)
    expect(lines).toEqual([{
      event: "mcp.request", path: "/mcp/v2", httpMethod: "POST", mcpMethod: "tools/call", tool: "spaces.list",
      status: 200, outcome: "ok", errorKind: null, grantId: "grant-1", clientId: "client-1", app: "agent",
      mcpClient: "test-client", durationMs: expect.any(Number), introspectMs: expect.any(Number), introspectStatus: 200,
      rpcCount: 0, rpcMs: 0, rpcError: null, revision: null,
    }])
    const serialized = JSON.stringify(lines)
    for (const secret of [BEARER, INLINE_TOKEN, "test-secret", "private words"]) expect(serialized).not.toContain(secret)
  })

  it("names a tool failure by kind, never by its message", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json(introspection()))
    vi.spyOn(inlineApi, "createInlineApi").mockReturnValue(fixtureApi(vi.fn(async () => {
      throw new ProtocolClientError("not-connected", { message: "upstream said private words" })
    })))
    const log = vi.spyOn(console, "info").mockImplementation(() => {})

    expect((await app().fetch(toolCall("spaces.list"))).status).toBe(200)
    const [line] = requestLines(log)
    expect(line).toMatchObject({ tool: "spaces.list", status: 200, outcome: "error", errorKind: "rpc_unavailable" })
    expect(JSON.stringify(requestLines(log))).not.toContain("private words")
  })

  it.each([
    ["a revoked token", async () => new Response(null, { status: 401 }), 401, "invalid_token", 401],
    ["an introspection gateway error", async () => new Response("bad gateway", { status: 502 }), 502, "oauth_introspection_failed", 502],
    ["an unreachable introspection endpoint", async () => { throw new TypeError("fetch failed") }, 502, "oauth_introspection_unavailable", null],
  ] as const)("tells %s apart", async (_label, introspect, status, errorKind, introspectStatus) => {
    vi.spyOn(globalThis, "fetch").mockImplementation(introspect)
    const log = vi.spyOn(console, "info").mockImplementation(() => {})

    expect((await app().fetch(toolCall("spaces.list"))).status).toBe(status)
    expect(requestLines(log)).toEqual([expect.objectContaining({
      status, outcome: "error", errorKind, introspectStatus, introspectMs: expect.any(Number), grantId: null, tool: null,
    })])
  })

  it("logs a missing bearer and a rate-limited request without contacting introspection", async () => {
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json(introspection()))
    vi.spyOn(inlineApi, "createInlineApi").mockReturnValue(fixtureApi(vi.fn(async () => [])))
    const server = createApp({
      issuer: "http://localhost:8791", oauthInternalSharedSecret: "test-secret",
      endpointRateLimits: { ...defaultConfig().endpointRateLimits, mcpRequest: { max: 1, windowMs: 60_000 } },
    })
    const log = vi.spyOn(console, "info").mockImplementation(() => {})
    const anonymous = toolCall("spaces.list")
    anonymous.headers.delete("authorization")
    expect((await server.fetch(anonymous)).status).toBe(401)
    expect((await server.fetch(toolCall("spaces.list"))).status).toBe(429)
    expect(requestLines(log).map((line) => [line.status, line.errorKind, line.introspectMs])).toEqual([[401, "missing_authorization", null], [429, "rate_limited", null]])
    expect(fetch).toHaveBeenCalledTimes(0)
  })
})

describe("traceMcpRequest", () => {
  it("sums each Inline RPC and records the first failure kind", async () => {
    const lines: McpRequestLine[] = []
    let calls = 0
    const api = inlineApi.createInlineApi({
      baseUrl: "https://api.inline.test", token: INLINE_TOKEN, allowed: { allowedSpaceIds: [10n] },
      rpc: {
        async invoke() {
          calls += 1
          await new Promise((resolve) => setTimeout(resolve, 5))
          throw new ProtocolClientError("rpc-error", { code: RpcError_Code.CHAT_ID_INVALID, message: "private words" })
        },
      },
    })
    await traceMcpRequest(new Request("http://localhost/mcp/v2", { method: "POST" }), "/mcp/v2", async () => {
      await api.listSpaces({}).catch(() => undefined)
      return Response.json({})
    }, (line) => lines.push(line))

    expect(calls).toBeGreaterThan(0)
    expect(lines).toEqual([expect.objectContaining({
      rpcCount: calls, rpcMs: expect.any(Number), rpcError: "rpc_error:CHAT_ID_INVALID", status: 200,
    })])
    expect(lines[0]!.rpcMs).toBeGreaterThanOrEqual(4)
  })

  it("writes a streamed response's line only once the stream ends, including its time", async () => {
    const lines: McpRequestLine[] = []
    let finish!: () => void
    const done = new Promise<void>((resolve) => { finish = resolve })
    const response = await traceMcpRequest(new Request("http://localhost/mcp", { method: "POST" }), "/mcp", async () => {
      const body = new ReadableStream<Uint8Array>({
        async start(controller) {
          controller.enqueue(new TextEncoder().encode("event: message\n\n"))
          await done
          RequestLog.noteTool("messages.list", null)
          controller.close()
        },
      })
      return new Response(body, { headers: { "content-type": "text/event-stream" } })
    }, (line) => lines.push(line))

    const text = response.text()
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(lines).toEqual([])
    finish()
    expect(await text).toBe("event: message\n\n")
    expect(lines).toEqual([expect.objectContaining({ path: "/mcp", tool: "messages.list", mcpMethod: "tools/call", status: 200, outcome: "ok" })])
    expect(lines[0]!.durationMs).toBeGreaterThanOrEqual(9)
  })

  it("logs a cancelled stream once", async () => {
    const lines: McpRequestLine[] = []
    const response = await traceMcpRequest(new Request("http://localhost/mcp", { method: "GET" }), "/mcp", async () =>
      new Response(new ReadableStream<Uint8Array>({ pull: () => new Promise(() => {}) }), { headers: { "content-type": "text/event-stream" } }),
    (line) => lines.push(line))
    await response.body!.cancel()
    await response.body!.cancel().catch(() => undefined)
    expect(lines).toEqual([expect.objectContaining({ httpMethod: "GET", status: 200 })])
  })

  it("logs an internal failure as a 500 and rethrows it", async () => {
    const lines: McpRequestLine[] = []
    const failure = new Error("private words")
    await expect(traceMcpRequest(new Request("http://localhost/mcp", { method: "POST" }), "/mcp", async () => {
      throw failure
    }, (line) => lines.push(line))).rejects.toBe(failure)
    expect(lines).toEqual([expect.objectContaining({ status: 500, errorKind: "mcp_internal_error", outcome: "error" })])
  })

  it("never lets a broken writer change the response", async () => {
    const response = await traceMcpRequest(new Request("http://localhost/mcp", { method: "POST" }), "/mcp", async () =>
      Response.json({ ok: true }),
    () => { throw new Error("log sink down") })
    expect(response.status).toBe(200)
  })
})

describe("failure classification", () => {
  it.each([
    [new ProtocolClientError("rpc-error", { code: RpcError_Code.CHAT_ID_INVALID }), "rpc_error:CHAT_ID_INVALID"],
    [new ProtocolClientError("rpc-error"), "rpc_error:unknown"],
    [new ProtocolClientError("timeout"), "rpc_timeout"],
    [new ProtocolClientError("not-connected"), "rpc_unavailable"],
    [new ProtocolClientError("commit-outcome-unknown"), "rpc_commit_unknown"],
    [new ProtocolClientError("capacity-exceeded"), "rpc_capacity_exceeded"],
    [new InlineSdkAuthenticationError("session_revoked" as never, 0 as never), "inline_unauthenticated"],
    [Object.assign(new Error("x"), { name: "AbortError" }), "aborted"],
    [new Error("private words"), "unexpected"],
    ["a string", "unexpected"],
  ])("classifies %s", (error, kind) => {
    expect(classifyMcpFailure(error)).toBe(kind)
    expect(toolFailureKind(error)).toBe(kind)
  })

  it("only lets identifier-like kinds through", () => {
    expect(sanitizeKind("oauth_introspection_failed")).toBe("oauth_introspection_failed")
    expect(sanitizeKind("tools/call")).toBe("tools/call")
    expect(sanitizeKind("Bearer abc def")).toBe("other")
    expect(sanitizeKind("x".repeat(65))).toBe("other")
    expect(sanitizeKind("")).toBeNull()
    expect(sanitizeKind(42)).toBeNull()
  })
})

describe("Sentry scrubbing", () => {
  it("keeps the exception type and frames, drops messages, request data and context", () => {
    const event = {
      type: undefined,
      message: "private words",
      request: { headers: { authorization: `Bearer ${BEARER}` } },
      user: { id: "1" },
      extra: { body: "private words" },
      breadcrumbs: [{ message: "private words" }],
      contexts: { runtime: { name: "bun" }, trace: { trace_id: "t" }, state: { value: "private words" } },
      exception: { values: [{ type: "TypeError", value: "private words", stacktrace: { frames: [{ filename: "handler.js", lineno: 3, vars: { token: BEARER } }] } }] },
    } as unknown as ErrorEvent
    const scrubbed = scrubSentryEvent(event)
    expect(scrubbed).toEqual({
      type: undefined,
      contexts: { runtime: { name: "bun" } },
      exception: { values: [{ type: "TypeError", stacktrace: { frames: [{ filename: "handler.js", lineno: 3 }] } }] },
    })
  })
})

describe("Sentry Logs sink", () => {
  afterEach(() => setRequestLogSink(null))

  it("receives each request line alongside stdout, and a failing sink changes nothing", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(null, { status: 401 }))
    vi.spyOn(console, "info").mockImplementation(() => {})
    const sunk: McpRequestLine[] = []
    setRequestLogSink((line) => sunk.push(line))
    expect((await app().fetch(toolCall("spaces.list"))).status).toBe(401)
    expect(sunk).toEqual([expect.objectContaining({ event: "mcp.request", status: 401, errorKind: "invalid_token" })])

    setRequestLogSink(() => { throw new Error("sentry down") })
    expect((await app().fetch(toolCall("spaces.list"))).status).toBe(401)
  })

  it("sends the closed fields without nulls, at a level that follows the outcome", () => {
    const line: McpRequestLine = {
      event: "mcp.request", path: "/mcp/v2", httpMethod: "POST", mcpMethod: "tools/call", tool: "spaces.list",
      status: 200, outcome: "ok", errorKind: null, grantId: "grant-1", clientId: "client-1", app: null,
      mcpClient: null, durationMs: 12, introspectMs: 3, introspectStatus: 200, rpcCount: 2, rpcMs: 8, rpcError: null, revision: null,
    }
    expect(requestLogAttributes(line)).toEqual({
      path: "/mcp/v2", httpMethod: "POST", mcpMethod: "tools/call", tool: "spaces.list", status: 200, outcome: "ok",
      grantId: "grant-1", clientId: "client-1", durationMs: 12, introspectMs: 3, introspectStatus: 200, rpcCount: 2, rpcMs: 8,
    })
    expect(requestLogLevel(line)).toBe("info")
    expect(requestLogLevel({ ...line, outcome: "error", errorKind: "rpc_unavailable" })).toBe("warn")
    expect(requestLogLevel({ ...line, status: 502, outcome: "error", errorKind: "oauth_introspection_failed" })).toBe("error")
    expect(requestLogLevel({ ...line, status: 500, outcome: "error", errorKind: "http_500" })).toBe("error")
    expect(requestLogLevel({ ...line, status: 500, outcome: "error", errorKind: "client_cancelled" })).toBe("warn")
  })

  it("lets only request lines leave as Sentry logs", () => {
    expect(keepRequestLog({ message: "mcp.request", level: "info" })).toEqual({ message: "mcp.request", level: "info" })
    expect(keepRequestLog({ message: "console capture with private words", level: "info" })).toBeNull()
  })
})
