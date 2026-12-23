import { describe, expect, it } from "vitest"
import {
  SidecarError,
  inboundEventNeedsSenderResolution,
  normalizeInboundEvent,
  normalizeError,
  normalizeWidgetCall,
  normalizeUploadKind,
  parseInlineId,
  parseUnsigned64Id,
  parseOptionalInt,
  parseTarget,
  redactText,
  redactUrl,
  readOptionalBoolean,
  readOptionalNumber,
  readInlineIdArray,
  readRequiredString,
  safeJson,
} from "../src/sidecar/contract.js"

describe("sidecar contract helpers", () => {
  it("delivers bot settings events without unused sender hydration", () => {
    expect(inboundEventNeedsSenderResolution({ kind: "bot.chatSettings.request" })).toBe(false)
    expect(inboundEventNeedsSenderResolution({ kind: "bot.chatSettings.item.invoke" })).toBe(false)
    expect(inboundEventNeedsSenderResolution({ kind: "message.new" })).toBe(true)
    expect(inboundEventNeedsSenderResolution({ kind: "message.action.invoke" })).toBe(true)
  })

  it("serializes bigint, binary, arrays, and objects into JSON-safe values", () => {
    expect(safeJson({
      id: 123n,
      binary: new Uint8Array([104, 105]),
      bad: Number.NaN,
      skip: undefined,
      nested: [1n, undefined, true],
    })).toEqual({
      id: "123",
      binary: "aGk=",
      bad: null,
      nested: ["1", null, true],
    })
  })

  it("parses explicit chat and user targets", () => {
    expect(parseTarget({ target: { chatId: "42" } })).toEqual({ chatId: 42n })
    expect(parseTarget({ userId: 99 })).toEqual({ userId: 99n })
  })

  it("rejects ambiguous, missing, or invalid targets as bad format", () => {
    expect(() => parseTarget({ target: { chatId: "1", userId: "2" } })).toThrow(SidecarError)
    expect(() => parseTarget({ target: {} })).toThrow(SidecarError)
    expect(() => parseTarget({ chatId: "not-a-number" })).toThrow(SidecarError)
    expect(() => parseTarget({ userId: "0" })).toThrow(SidecarError)

    for (const input of [
      () => parseTarget({ target: { chatId: "1", userId: "2" } }),
      () => parseTarget({ target: {} }),
      () => parseTarget({ chatId: "not-a-number" }),
      () => parseTarget({ userId: "0" }),
    ]) {
      try {
        input()
      } catch (error) {
        expect(error).toBeInstanceOf(SidecarError)
        expect((error as SidecarError).errorKind).toBe("bad_format")
      }
    }
  })

  it("bounds signed 64-bit IDs and first-seen deduplicates bounded arrays", () => {
    expect(parseInlineId("9223372036854775807", "messageId")).toBe(9_223_372_036_854_775_807n)
    expect(readInlineIdArray({ messageIds: ["3", "1", "3", 2] }, "messageIds", 100, true))
      .toEqual([3n, 1n, 2n])

    for (const value of ["0", "-1", "+1", "1.5", "9223372036854775808", Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => parseInlineId(value, "messageId")).toThrow(SidecarError)
    }
    expect(() => readInlineIdArray({ messageIds: "1,2" }, "messageIds", 100, true)).toThrow(SidecarError)
    expect(() => readInlineIdArray({ messageIds: [] }, "messageIds", 100, true)).toThrow(SidecarError)
    expect(() => readInlineIdArray({ messageIds: Array.from({ length: 101 }, () => "1") }, "messageIds", 100, true))
      .toThrow("messageIds supports at most 100 items")
  })

  it("accepts the full unsigned 64-bit request ID contract", () => {
    expect(parseUnsigned64Id("9223372036854775808", "requestId")).toBe(9_223_372_036_854_775_808n)
    expect(parseUnsigned64Id("18446744073709551615", "requestId")).toBe(18_446_744_073_709_551_615n)

    for (const value of ["0", "-1", "+1", "1.5", "18446744073709551616", Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => parseUnsigned64Id(value, "requestId")).toThrow(SidecarError)
    }
  })

  it("normalizes upload kind from explicit values and file extensions", () => {
    expect(normalizeUploadKind("image", "ignored.bin")).toBe("photo")
    expect(normalizeUploadKind("voice", "ignored.bin")).toBe("voice")
    expect(normalizeUploadKind(undefined, "photo.HEIC")).toBe("photo")
    expect(normalizeUploadKind(undefined, "clip.mov")).toBe("video")
    expect(normalizeUploadKind(undefined, "archive.zip")).toBe("document")
  })

  it("normalizes typed and inferred errors for HTTP responses", () => {
    expect(normalizeError(new SidecarError("invalid target", "bad_format")).status).toBe(400)
    expect(normalizeError(new SidecarError("private file", "forbidden")).status).toBe(403)
    expect(normalizeError(new SidecarError("missing chat", "not_found")).status).toBe(404)
    expect(normalizeError(new SidecarError("large file", "too_long")).status).toBe(413)
    expect(normalizeError(new SidecarError("slow down", "rate_limited")).status).toBe(429)
    expect(normalizeError(new SidecarError("network closed", "transient")).status).toBe(503)
    expect(normalizeError(new SidecarError("unexpected", "unknown")).status).toBe(500)
    expect(normalizeError(new Error("rate limit exceeded")).errorKind).toBe("rate_limited")
    expect(normalizeError(new Error("network closed")).errorKind).toBe("transient")
    expect(normalizeError(new Error("unauthorized")).status).toBe(403)
    expect(normalizeError(new Error("weird failure")).errorKind).toBe("unknown")
  })

  it("never marks a dispatched mutation with a lost result as retry-safe", () => {
    const lost = (message: string) => Object.assign(new Error(message), { code: "commit-outcome-unknown" })
    for (const message of [
      "RPC timed out after dispatch",
      "Connection reopened before the RPC result arrived",
      "RPC transport failed after dispatch: TransportError: socket closed",
    ]) {
      expect(normalizeError(lost(message))).toEqual({ status: 504, errorKind: "unknown", message, outcomeUnknown: true })
    }
    // Server pacing: classified by rpc code, with the server's wait passed through.
    const flood = (rpcCode: number, retryAfterSeconds?: number) =>
      Object.assign(new Error("Too many requests"), { code: "rpc-error", rpcCode, retryAfterSeconds })
    expect(normalizeError(flood(3, 7))).toEqual({
      status: 429, errorKind: "rate_limited", message: "Too many requests", retryAfterSeconds: 7,
    })
    expect(normalizeError(flood(429))).toEqual({ status: 429, errorKind: "rate_limited", message: "Too many requests" })
    expect(normalizeError(flood(2, 7)).errorKind).toBe("unknown")
    expect(normalizeError(new Error("Too many requests: rate limited, retry after 9 s")).errorKind).toBe("rate_limited")
    // A refused request keeps the server's reason, even when it reads like "missing".
    const badRequest = (rpcCode: number, message: string) =>
      Object.assign(new Error(message), { code: "rpc-error", rpcCode })
    expect(normalizeError(badRequest(400, "Widget is missing its closing </iframe>"))).toEqual({
      status: 400, errorKind: "bad_format", message: "Widget is missing its closing </iframe>",
    })
    expect(normalizeError(badRequest(1, "A message can have one widget")).errorKind).toBe("bad_format")
    // Never sent: the SDK's plain timeout and a missing connection stay retry-safe.
    expect(normalizeError(Object.assign(new Error("timeout"), { code: "timeout" })).errorKind).toBe("transient")
    expect(normalizeError(new Error("network closed")).outcomeUnknown).toBeUndefined()
  })

  it("reads the SDK error that sendMessage wraps", () => {
    const wrapped = (text: string, details: Record<string, unknown>) =>
      new Error(`sendMessage: request failed (${text})`, { cause: Object.assign(new Error(text), details) })
    expect(normalizeError(wrapped("transport failed: socket closed", { code: "commit-outcome-unknown" }))).toEqual({
      status: 504,
      errorKind: "unknown",
      message: "sendMessage: request failed (transport failed: socket closed)",
      outcomeUnknown: true,
    })
    expect(normalizeError(wrapped("Too many requests", { code: "rpc-error", rpcCode: 3, retryAfterSeconds: 7 })))
      .toMatchObject({ errorKind: "rate_limited", retryAfterSeconds: 7 })
    expect(normalizeError(wrapped("Widget is missing its closing </iframe>", { code: "rpc-error", rpcCode: 400 })).errorKind)
      .toBe("bad_format")
    expect(normalizeError(wrapped("timeout", { code: "timeout" })).errorKind).toBe("transient")
  })

  it("redacts configured secrets without treating empty secrets as matches", () => {
    expect(redactText("token before inline-secret after", [
      { value: "", label: "[EMPTY]" },
      { value: undefined, label: "[UNDEFINED]" },
      { value: "inline-secret", label: "[INLINE_TOKEN]" },
    ])).toBe("token before [INLINE_TOKEN] after")
    expect(redactText(new Error("sidecar-secret failed"), [
      { value: "sidecar-secret", label: "[INLINE_SIDECAR_TOKEN]" },
    ])).toBe("[INLINE_SIDECAR_TOKEN] failed")
  })

  it("redacts credentials and token-like URL parameters", () => {
    expect(redactUrl("http://user:pass@127.0.0.1/mock?token=secret&apiToken=also-secret&ok=1"))
      .toBe("http://redacted:redacted@127.0.0.1/mock?token=redacted&apiToken=redacted&ok=1")
    expect(redactUrl("not a url")).toBe("not a url")
  })

  it("normalizes message inbound events into the Python adapter contract", () => {
    expect(normalizeInboundEvent({
      kind: "message.new",
      chatId: 10n,
      seq: 7,
      date: 123n,
      message: {
        id: 99n,
        fromId: 42n,
        chatId: 10n,
        peerId: { type: { oneofKind: "chat", chat: { chatId: 10n } } },
        message: "hello",
        out: false,
        mentioned: true,
        replyToMsgId: 88n,
        date: 123n,
        replies: { chatId: 11n },
        media: { media: { oneofKind: "photo", photo: { photoId: 5n } } },
      },
    }, "1600", {
      id: "42",
      firstName: "Ada",
      lastName: "Lovelace",
      username: "ada",
    }, "inlinebot")).toEqual({
      kind: "message.new",
      chatId: "10",
      seq: 7,
      date: "123",
      meId: "1600",
      meUsername: "inlinebot",
      sender: {
        id: "42",
        firstName: "Ada",
        lastName: "Lovelace",
        username: "ada",
      },
      message: {
        id: "99",
        fromId: "42",
        chatId: "10",
        peerId: { type: { oneofKind: "chat", chat: { chatId: "10" } } },
        message: "hello",
        out: false,
        mentioned: true,
        replyToMsgId: "88",
        date: "123",
        entities: null,
        media: { media: { oneofKind: "photo", photo: { photoId: "5" } } },
        attachments: null,
        reactions: null,
        replies: { chatId: "11" },
        actions: null,
        rev: null,
        raw: {
          id: "99",
          fromId: "42",
          chatId: "10",
          peerId: { type: { oneofKind: "chat", chat: { chatId: "10" } } },
          message: "hello",
          out: false,
          mentioned: true,
          replyToMsgId: "88",
          date: "123",
          replies: { chatId: "11" },
          media: { media: { oneofKind: "photo", photo: { photoId: "5" } } },
        },
      },
    })
  })

  it.each(["threadBacklink", "pinnedMessage"])("preserves typed %s service metadata through normalization", (oneofKind) => {
    const serviceMessage = { event: { oneofKind, [oneofKind]:
      oneofKind === "threadBacklink" ? { sourceChatId: 99n } : { messageId: 3n },
    } }
    expect(normalizeInboundEvent({ kind: "message.new", chatId: 10n,
      message: { id: 1n, serviceMessage },
    }, "777")).toMatchObject({ message: {
      serviceMessage: { event: { oneofKind, [oneofKind]: oneofKind === "threadBacklink" ? { sourceChatId: "99" } : { messageId: "3" } } },
      raw: { serviceMessage: { event: { oneofKind } } },
    } })
  })

  it("normalizes action callback data to base64", () => {
    expect(normalizeInboundEvent({
      kind: "message.action.invoke",
      interactionId: 1n,
      chatId: 2n,
      messageId: 3n,
      actorUserId: 4n,
      actionId: "cl:abc:0",
      data: new Uint8Array([99, 108]),
      seq: 8,
      date: 9n,
    }, "1600", undefined, "inlinebot")).toEqual({
      kind: "message.action.invoke",
      interactionId: "1",
      chatId: "2",
      messageId: "3",
      actorUserId: "4",
      actionId: "cl:abc:0",
      data: "Y2w=",
      dataBase64: "Y2w=",
      seq: 8,
      date: "9",
      meId: "1600",
      meUsername: "inlinebot",
    })
  })

  it("forwards a widget call's name and JSON payload as text", () => {
    const payload = new TextEncoder().encode('{"slot":"10:00"}')
    const event = normalizeInboundEvent({
      kind: "message.action.invoke",
      interactionId: 1n,
      chatId: 2n,
      messageId: 3n,
      actorUserId: 4n,
      actionId: "revenue",
      data: new Uint8Array(),
      widgetCall: { name: "pick", payload },
      seq: 8,
      date: 9n,
    }, "1600") as Record<string, unknown>
    expect(event.widgetCall).toEqual({ name: "pick", payloadJson: '{"slot":"10:00"}' })
    expect(event.dataBase64).toBe("")
    expect(normalizeWidgetCall({ name: "ping", payload: new Uint8Array() })).toEqual({ name: "ping", payloadJson: null })
    expect(normalizeWidgetCall(undefined)).toBeNull()
  })

  it("reads primitive request fields conservatively", () => {
    const record = {
      text: " hello ",
      enabled: "yes",
      disabled: "0",
      limit: "12",
      badLimit: "x",
    }
    expect(readRequiredString(record, "text")).toBe("hello")
    expect(readOptionalBoolean(record, "enabled")).toBe(true)
    expect(readOptionalBoolean(record, "disabled")).toBe(false)
    expect(readOptionalNumber(record, "limit")).toBe(12)
    expect(readOptionalNumber(record, "badLimit")).toBeUndefined()
    expect(parseOptionalInt("8794")).toBe(8794)
    expect(parseOptionalInt(" 8794 ")).toBe(8794)
    expect(parseOptionalInt("8794ms")).toBeUndefined()
    expect(parseOptionalInt("")).toBeUndefined()
  })
})
