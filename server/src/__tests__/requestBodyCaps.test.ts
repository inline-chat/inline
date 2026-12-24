import { afterAll, beforeAll, describe, expect, it, spyOn } from "bun:test"
import { makeCandidateHttpApplication } from "@in/server/core/http/candidateApplication"
import { startCoreProductionServer, type CoreProductionServerHandle } from "@in/server/core/http/productionHost"
import { SessionsModel } from "@in/server/db/models/sessions"
import { generateToken, hashToken } from "@in/server/utils/auth"
import { useLiveHttpApp } from "./liveHttpApp"
import { setupTestLifecycle, testUtils } from "./setup"

const MB = 1024 * 1024
const SIGNED_OUT_CAP = 64 * 1024
const CONTENT_TYPES = [
  undefined, "application/json", "application/x-www-form-urlencoded", "text/plain",
  "multipart/form-data; boundary=b", "application/octet-stream", "application/xml",
]
const typed = (contentType: string | undefined): Record<string, string> =>
  contentType === undefined ? {} : { "content-type": contentType }
const app = useLiveHttpApp()
let server: CoreProductionServerHandle

/** Valid JSON of exactly `size` bytes: many small nested arrays. */
const nestedJson = (size: number): string => {
  const unit = `${"[".repeat(512)}${"]".repeat(512)},`
  const body = `[${unit.repeat(Math.floor((size - 3) / unit.length))}0]`
  return body + " ".repeat(size - body.length)
}

const chunked = (body: string) => {
  const bytes = new TextEncoder().encode(body)
  let sent = 0
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent >= bytes.length) { controller.close(); return }
      controller.enqueue(bytes.subarray(sent, sent + 64 * 1024))
      sent += 64 * 1024
    },
  })
}

const send = async (path: string, headers: Record<string, string>, body: string, declared = true, method = "POST") => {
  const response = await fetch(`http://127.0.0.1:${server.port}${path}`, {
    method, headers, body: declared ? new TextEncoder().encode(body) : chunked(body),
  })
  return { status: response.status, body: await response.text() }
}

/** Runs requests and returns the length of the longest text the process parsed as JSON meanwhile. */
const longestParsed = async (run: () => Promise<void>): Promise<number> => {
  const parse = spyOn(JSON, "parse")
  try {
    await run()
    return Math.max(0, ...parse.mock.calls.map(([text]) => String(text).length))
  } finally {
    parse.mockRestore()
  }
}

describe("request body caps", () => {
  setupTestLifecycle()

  beforeAll(async () => {
    server = await startCoreProductionServer({
      application: makeCandidateHttpApplication({ middleware: { isProduction: false } }),
      hostname: "127.0.0.1", inlineProtocolConfiguration: { enabled: false },
      markShuttingDown: () => {}, bindRealtimeServer: () => {},
    })
  })
  afterAll(() => server.shutdown())

  const signedIn = async (email: string) => {
    const user = await testUtils.createUser(email)
    const { token } = await generateToken(user.id)
    await SessionsModel.create({ userId: user.id, tokenHash: hashToken(token), personalData: {}, clientType: "api" })
    return { user, token }
  }

  it("reads up to 64 KB on routes without a sign-in and refuses one byte more", async () => {
    for (const path of [
      "/v1/sendEmailCode", "/v1/verifyEmailCode", "/oauth/token", "/waitlist/subscribe", "/oauth/mcp-events",
      `/email/unsubscribe/${"x".repeat(43)}`,
    ]) {
      for (const contentType of CONTENT_TYPES) {
        for (const declared of [true, false]) {
          const atCap = await send(path, typed(contentType), nestedJson(SIGNED_OUT_CAP), declared)
          expect([path, contentType, declared, atCap.status === 413]).toEqual([path, contentType, declared, false])
          // The legacy routes answer without reading a type they don't parse.
          if (path.startsWith("/email/") || (contentType !== undefined && contentType !== "application/xml")) {
            const over = await send(path, typed(contentType), nestedJson(SIGNED_OUT_CAP + 1), declared)
            expect([path, contentType, declared, over])
              .toEqual([path, contentType, declared, { status: 413, body: "Request body too large" }])
          }
        }
      }
    }
  })

  it("reads nothing above 64 KB, or without a length, before the sign-in", async () => {
    for (const path of ["/v1/getMe", "/v1/getUser", "/v1/sendMessage", "/v1/getChatHistory"]) {
      for (const contentType of CONTENT_TYPES) {
        for (const authorization of [undefined, "Bearer 1:INunknown"]) {
          const headers = { ...typed(contentType), ...(authorization ? { authorization } : {}) }
          const longest = await longestParsed(async () => {
            for (const [size, declared] of [[SIGNED_OUT_CAP + 1, true], [2 * MB, true], [SIGNED_OUT_CAP, false], [3 * MB, false]] as const) {
              const response = await send(path, headers, nestedJson(size), declared)
              expect([path, contentType, size, declared, response.status])
                .toEqual([path, contentType, size, declared, 401])
            }
          })
          expect(longest).toBeLessThan(SIGNED_OUT_CAP)
        }
      }
    }
  })

  it("reads up to 2 MB once signed in and refuses one byte more", async () => {
    const { token } = await signedIn("caps-two-mb@example.com")
    const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" }
    for (const [path, status] of [["/v1/getMe", 200], ["/v1/sendMessage", 400]] as const) {
      for (const declared of [true, false]) {
        expect([path, declared, (await send(path, headers, nestedJson(2 * MB), declared)).status])
          .toEqual([path, declared, status])
        expect(await send(path, headers, nestedJson(2 * MB + 1), declared))
          .toEqual({ status: 413, body: "Request body too large" })
      }
    }
  })

  it("caps every spelling of a media type", async () => {
    for (const contentType of [
      ...CONTENT_TYPES, "APPLICATION/JSON", "application/json; charset=utf-8", "application/json ;x=1",
      "application/vnd.api+json", "application/json, text/plain", ";application/json", "text/json",
    ]) {
      for (const path of ["/v1/getMe", "/v1/sendEmailCode", "/oauth/token", "/bot/sendMessage", "/v1/rpc", "/nowhere"]) {
        const response = await send(path, typed(contentType), nestedJson(3 * MB))
        expect([path, contentType, response.status]).toEqual([path, contentType, 413])
      }
    }
  })

  it("reads 100 KB from the transcription worker once its secret is checked", async () => {
    const secret = "request-body-caps-secret-0123456789"
    const previous = process.env["GRID_TRANSCRIPTION_WORKER_SECRET"]
    process.env["GRID_TRANSCRIPTION_WORKER_SECRET"] = secret
    try {
      // Six bytes for every character, as JSON writes control characters.
      const body = JSON.stringify({ workerId: "worker", segmentId: crypto.randomUUID(), text: "\u0001".repeat(16_500) })
      expect(body.length).toBeGreaterThan(99_000)
      const late = (token: string, declared: boolean, text = body) => send("/_internal/grid-transcription/late",
        { authorization: `Bearer ${token}`, "content-type": "application/json" }, text, declared)
      for (const declared of [true, false]) {
        expect(await late(secret, declared)).toEqual({ status: 200, body: JSON.stringify({ messageId: null }) })
        const longest = await longestParsed(async () => {
          expect((await late("another-secret", declared)).status).toBe(401)
        })
        expect(longest).toBeLessThan(SIGNED_OUT_CAP)
        expect((await late(secret, declared, nestedJson(256 * 1024 + 1))).status).toBe(413)
      }
    } finally {
      if (previous === undefined) delete process.env["GRID_TRANSCRIPTION_WORKER_SECRET"]
      else process.env["GRID_TRANSCRIPTION_WORKER_SECRET"] = previous
    }
  })

  it("reads no bot body before the token is accepted", async () => {
    const { token } = await signedIn("caps-person@example.com")
    const body = nestedJson(8 * MB)
    const longest = await longestParsed(async () => {
      for (const [path, authorization, method] of [
        ["/bot/setMySkills", undefined, "POST"],
        ["/bot/setMySkills", "Bearer 1:INunknown", "POST"],
        ["/bot/setMySkills", `Bearer ${token}`, "POST"],
        ["/bot1:INunknown/setMySkills", undefined, "POST"],
        ["/bot1:INunknown/setMySkills", undefined, "PUT"],
        ["/bot/setMySkills", undefined, "PATCH"],
      ] as const) {
        const headers = { "content-type": "application/json", ...(authorization ? { authorization } : {}) }
        const response = await send(path, headers, body, true, method)
        expect([path, method, response.status]).toEqual([path, method, 401])
      }
    })
    expect(longest).toBeLessThan(MB)
    expect((await send("/bot/setMySkills", { "content-type": "application/json" }, `${body} `)).status).toBe(413)
  })

  it("answers getMe promptly whatever its body holds", async () => {
    const { user, token } = await signedIn("caps-getme@example.com")
    const getMe = (body: string) => app.handle(new Request("http://localhost/v1/getMe", {
      method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body,
    }))
    expect((await getMe("{}")).status).toBe(200)
    const body = JSON.stringify("a".repeat(8 * MB))
    const startedAt = performance.now()
    const response = await getMe(body)
    expect(response.status).toBe(200)
    expect(((await response.json()) as { result: { user: { id: number } } }).result.user.id).toBe(user.id)
    expect(performance.now() - startedAt).toBeLessThan(1_000)
  })
})
