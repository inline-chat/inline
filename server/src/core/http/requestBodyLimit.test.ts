import { describe, expect, test } from "bun:test"
import {
  bodyAwaitingSignIn,
  BOT_SKILLS_REQUEST_MAX_BYTES,
  DEFAULT_HTTP_REQUEST_MAX_BYTES,
  httpRequestBodyCaps,
  isLegacyFileUploadRequest,
  limitHttpRequestBody,
  SELF_BOUNDED_REQUEST_MAX_BYTES,
  SIGNED_IN_REQUEST_MAX_BYTES,
  SIGNED_OUT_REQUEST_MAX_BYTES,
} from "./requestBodyLimit"

describe("HTTP request body limits", () => {
  test("only the legacy POST upload route receives the larger listener allowance", () => {
    expect(isLegacyFileUploadRequest(new Request("http://inline.test/v1/uploadFile", { method: "POST" }))).toBe(true)
    for (const [path, method] of [["/v1/uploadFile", "GET"], ["/v1/sendMessage", "POST"], ["/v1/uploadFile/extra", "POST"]]) {
      expect(isLegacyFileUploadRequest(new Request(`http://inline.test${path}`, { method }))).toBe(false)
    }
  })

  test("caps every route by its path, whatever the content type", () => {
    const caps = (path: string, contentType?: string) => httpRequestBodyCaps(new Request(`http://inline.test${path}`, {
      method: "POST", ...(contentType === undefined ? {} : { headers: { "content-type": contentType } }),
    }))
    const usual = [SIGNED_IN_REQUEST_MAX_BYTES, SIGNED_OUT_REQUEST_MAX_BYTES] as const
    const bounded = [SELF_BOUNDED_REQUEST_MAX_BYTES, SELF_BOUNDED_REQUEST_MAX_BYTES] as const
    for (const [paths, expected] of [
      [["/bot/setMySkills", "/bot42:TOKEN/setMySkills", "/bot42%3ATOKEN/setMySkills?x=1", "/bot42:TOKEN//setmyskills/"],
        [BOT_SKILLS_REQUEST_MAX_BYTES, SIGNED_OUT_REQUEST_MAX_BYTES]],
      [["/bot/uploadFile", "/bot42:TOKEN/uploadFile", "/bot42:TOKEN/uploadFile/", "/BOT/uploadfile"], [DEFAULT_HTTP_REQUEST_MAX_BYTES, SIGNED_OUT_REQUEST_MAX_BYTES]],
      [["/v1/rpc", "/v1/rpc/", "/V1//rpc", "/_internal/grid-transcription/late"], bounded],
      [[
        "/v1/sendMessage", "/bot/setMyCommands", "/bot/sendMessage", "/bot/x/setMySkills", "/bot/setMySkills/x",
        "/v1/setMySkills", "/bot/x/uploadFile", "/oauth/mcp-events", "/oauth/token", "/email/unsubscribe/x",
        "/v1/rpc/x", "/", "/nowhere",
      ], usual],
    ] as const) {
      for (const path of paths) {
        for (const contentType of [
          undefined, "application/json", "multipart/form-data; boundary=x", "application/octet-stream", "application/xml",
          "application/x-protobuf",
        ]) expect([path, contentType, caps(path, contentType)]).toEqual([path, contentType, expected])
      }
    }
  })

  test("raises the cap once the sender is signed in", async () => {
    const limited = (size: number, declared: boolean, length = size) => {
      const guarded = limitHttpRequestBody(new Request("http://inline.test/v1/sendMessage", {
        method: "POST", ...(declared ? { headers: { "content-length": `${length}` } } : {}),
        body: new ReadableStream<Uint8Array>({
          start(controller) { controller.enqueue(new Uint8Array(size)); controller.close() },
        }),
      }), 8, 4)
      if (guarded instanceof Response) throw new Error("Unexpected preflight failure")
      return guarded
    }
    expect(bodyAwaitingSignIn(limited(4, true).request)).toBeUndefined()
    for (const [size, declared] of [[5, true], [4, false], [5, false]] as const) {
      const { request } = limited(size, declared)
      bodyAwaitingSignIn(request)!()
      expect((await request.arrayBuffer()).byteLength).toBe(size)
    }
    for (const declared of [true, false]) {
      const guarded = limited(5, declared)
      await expect(guarded.request.arrayBuffer()).rejects.toThrow("Request body too large")
      expect((await guarded.limitReached).status).toBe(413)
    }
    const understated = limited(5, true, 4)
    expect(bodyAwaitingSignIn(understated.request)).toBeUndefined()
    await expect(understated.request.arrayBuffer()).rejects.toThrow("Request body too large")
    const over = limited(9, false)
    bodyAwaitingSignIn(over.request)!()
    await expect(over.request.arrayBuffer()).rejects.toThrow("Request body too large")
  })

  test("rejects declared oversized non-upload bodies before consumption", () => {
    let consumed = false
    const guarded = limitHttpRequestBody(new Request("http://inline.test/v1/sendMessage", {
      method: "POST", headers: { "content-length": "4" },
      body: new ReadableStream<Uint8Array>({ pull() { consumed = true } }, { highWaterMark: 0 }),
    }), 3)
    expect(guarded).toBeInstanceOf(Response)
    expect((guarded as Response).status).toBe(413)
    expect(consumed).toBe(false)
  })

  test("bounds chunked compatibility JSON bodies and cancels the request on overflow", async () => {
    const guarded = limitHttpRequestBody(new Request("http://inline.test/v1/sendMessage", {
      method: "POST", headers: { "content-type": "application/json" },
      body: new ReadableStream<Uint8Array>({
        start(controller) { controller.enqueue(new Uint8Array(4)); controller.close() },
      }),
    }), 3)
    if (guarded instanceof Response) throw new Error("Unexpected preflight failure")
    const read = guarded.request.text()
    await expect(read).rejects.toThrow("Request body too large")
    expect((await guarded.limitReached).status).toBe(413)
    expect(guarded.request.signal.aborted).toBe(true)
  })

  test("preserves bodies and carrier cancellation within the limit", async () => {
    const controller = new AbortController()
    const guarded = limitHttpRequestBody(new Request("http://inline.test/v1/sendMessage", {
      method: "POST", body: "abc", signal: controller.signal,
    }), 3)
    if (guarded instanceof Response) throw new Error("Unexpected preflight failure")
    expect(await guarded.request.text()).toBe("abc")
    const reason = new DOMException("disconnected", "AbortError")
    controller.abort(reason)
    expect(guarded.request.signal.reason).toBe(reason)
  })
})
