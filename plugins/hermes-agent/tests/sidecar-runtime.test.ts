import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process"
import http from "node:http"
import { readFileSync, writeFileSync } from "node:fs"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, describe, expect, it } from "vitest"

const dirs: string[] = []
const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

describe("sidecar runtime", () => {
  it("rejects non-loopback bind addresses", async () => {
    const dir = await tempDir()
    const outdir = path.join(dir, "bundle")
    buildSidecarBundle(outdir)

    const port = await getOpenPort()
    const sidecar = spawn(process.execPath, [path.join(outdir, "index.mjs")], {
      cwd: dir,
      env: {
        ...process.env,
        INLINE_TOKEN: "fake-inline-token",
        INLINE_SIDECAR_TOKEN: "runtime-token",
        INLINE_SIDECAR_PORT: String(port),
        INLINE_SIDECAR_BIND: "0.0.0.0",
        INLINE_STATE_PATH: path.join(dir, "state.json"),
      },
      stdio: ["ignore", "pipe", "pipe"],
    })
    const logs = collectOutput(sidecar)

    await waitForExit(sidecar, 2_000)

    expect(sidecar.exitCode).toBe(2)
    expect(logs()).toContain("INLINE_SIDECAR_BIND must be loopback")
  })

  it("rejects invalid sidecar ports", async () => {
    const dir = await tempDir()
    const outdir = path.join(dir, "bundle")
    buildSidecarBundle(outdir)

    const sidecar = spawn(process.execPath, [path.join(outdir, "index.mjs")], {
      cwd: dir,
      env: {
        ...process.env,
        INLINE_TOKEN: "fake-inline-token",
        INLINE_SIDECAR_TOKEN: "runtime-token",
        INLINE_SIDECAR_PORT: "70000",
        INLINE_SIDECAR_BIND: "127.0.0.1",
        INLINE_STATE_PATH: path.join(dir, "state.json"),
      },
      stdio: ["ignore", "pipe", "pipe"],
    })
    const logs = collectOutput(sidecar)

    await waitForExit(sidecar, 2_000)

    expect(sidecar.exitCode).toBe(2)
    expect(logs()).toContain("INLINE_SIDECAR_PORT must be an integer from 1 to 65535")
  })

  it("sends without receiving when started as a one-shot sender", async () => {
    const dir = await tempDir()
    const outdir = path.join(dir, "bundle")
    buildSidecarBundle(outdir)
    const voicePath = path.join(dir, "voice.ogg")
    await writeFile(voicePath, "fake voice")

    const callsFor = async (sendOnly: string) => {
      const port = await getOpenPort()
      const auth = { "x-hermes-sidecar-token": "runtime-token" }
      const sidecar = spawn(process.execPath, [path.join(outdir, "index.mjs")], {
        cwd: dir,
        env: {
          ...process.env,
          INLINE_TOKEN: "fake-inline-token",
          INLINE_BASE_URL: "http://127.0.0.1/mock-inline",
          INLINE_SIDECAR_TOKEN: "runtime-token",
          INLINE_SIDECAR_PORT: String(port),
          INLINE_SIDECAR_BIND: "127.0.0.1",
          INLINE_SIDECAR_SEND_ONLY: sendOnly,
          INLINE_STATE_PATH: path.join(dir, "state.json"),
          INLINE_SIDECAR_TEST_MOCK: "1",
          INLINE_SIDECAR_TEST_ALLOW_MOCK: "1",
        },
        stdio: ["ignore", "pipe", "pipe"],
      })
      const logs = collectOutput(sidecar)
      try {
        await waitForHttp(port, sidecar, logs)
        await expectOk(post(port, "/send-attachment", {
          target: { chatId: "123" }, path: voicePath, kind: "voice", mimeType: "audio/ogg",
          duration: 3, waveform: Buffer.from([0, 128, 255]).toString("base64"),
        }, auth))
        const health = await post(port, "/healthz", {}, auth)
        return (resultOf(health.body).diagnostics as { calls: Array<{ method: string; params: Record<string, unknown> }> }).calls
      } finally {
        await post(port, "/shutdown", {}, auth).catch(() => undefined)
        sidecar.kill("SIGTERM")
      }
    }

    const oneShot = await callsFor("1")
    expect(oneShot.map((call) => call.method)).not.toContain("consumeEvents")
    expect(oneShot.map((call) => call.method)).not.toContain("setMyBotCapabilities")
    expect(oneShot.find((call) => call.method === "uploadFile")?.params)
      .toMatchObject({ type: "voice", duration: 3, waveform: [0, 128, 255] })
    const gateway = await callsFor("0")
    expect(gateway.map((call) => call.method)).toContain("consumeEvents")
  })

  it("requires the sidecar token for health checks", async () => {
    const dir = await tempDir()
    const outdir = path.join(dir, "bundle")
    buildSidecarBundle(outdir)

    const port = await getOpenPort()
    const token = "runtime-token"
    const sidecar = spawn(process.execPath, [path.join(outdir, "index.mjs")], {
      cwd: dir,
      env: {
        ...process.env,
        INLINE_TOKEN: "fake-inline-token",
        INLINE_SIDECAR_TOKEN: token,
        INLINE_SIDECAR_PORT: String(port),
        INLINE_SIDECAR_BIND: "127.0.0.1",
        INLINE_STATE_PATH: path.join(dir, "state.json"),
        INLINE_CONNECT_RETRY_INITIAL_MS: "100",
        INLINE_CONNECT_RETRY_MAX_MS: "100",
      },
      stdio: ["ignore", "pipe", "pipe"],
    })
    const logs = collectOutput(sidecar)

    try {
      await waitForHttp(port, sidecar, logs)

      const unauthorized = await post(port, "/healthz", {}, {})
      expect(unauthorized.status).toBe(401)
      expect(unauthorized.body).toMatchObject({ ok: false, errorKind: "forbidden" })

      const wrongToken = await post(port, "/healthz", {}, { "x-hermes-sidecar-token": "wrong-token" })
      expect(wrongToken.status).toBe(401)
      expect(wrongToken.body).toMatchObject({ ok: false, errorKind: "forbidden" })

      const duplicateToken = await post(port, "/healthz", {}, { "x-hermes-sidecar-token": [token, token] })
      expect(duplicateToken.status).toBe(401)
      expect(duplicateToken.body).toMatchObject({ ok: false, errorKind: "forbidden" })

      const authorized = await post(port, "/healthz", {}, { "x-hermes-sidecar-token": token })
      expect(authorized.status).toBe(200)
      expect(authorized.body).toMatchObject({ ok: true })
      const health = authorized.body.result as Record<string, unknown>
      expect(health.connected).toBe(false)
      expect(health.inbound).toEqual({ consumerAttached: false, pending: [] })
      expect(health.connectRetryInitialMs).toBe(100)
      expect(health.connectRetryMaxMs).toBe(100)
      expect(Number(health.connectAttempts)).toBeGreaterThanOrEqual(1)
      expect(typeof health.connecting).toBe("boolean")

      const sendBeforeReady = await post(port, "/send", {
        target: { chatId: "123" },
        text: "hello",
      }, { "x-hermes-sidecar-token": token })
      expect(sendBeforeReady.status).toBe(503)
      expect(sendBeforeReady.body).toMatchObject({
        ok: false,
        errorKind: "transient",
      })

      const malformed = await postRaw(port, "/shutdown", "{", {
        "x-hermes-sidecar-token": token,
      })
      expect(malformed.status).toBe(400)
      expect(malformed.body).toMatchObject({
        ok: false,
        errorKind: "bad_format",
        error: "invalid JSON request body",
      })
    } finally {
      await post(port, "/shutdown", {}, { "x-hermes-sidecar-token": token }).catch(() => undefined)
      sidecar.kill("SIGTERM")
      await waitForExit(sidecar, 2_000)
    }
  })

  it("serves outbound and lookup endpoints with a connected mock SDK", async () => {
    const dir = await tempDir()
    const outdir = path.join(dir, "bundle")
    buildSidecarBundle(outdir)

    const port = await getOpenPort()
    const token = "runtime-token"
    const sidecar = spawn(process.execPath, [path.join(outdir, "index.mjs")], {
      cwd: dir,
      env: {
        ...process.env,
        INLINE_TOKEN: "fake-inline-token",
        INLINE_BASE_URL: "http://user:pass@127.0.0.1/mock-inline?token=query-secret&safe=1",
        INLINE_SIDECAR_TOKEN: token,
        INLINE_SIDECAR_PORT: String(port),
        INLINE_SIDECAR_BIND: "127.0.0.1",
        INLINE_STATE_PATH: path.join(dir, "state.json"),
        INLINE_SIDECAR_TEST_MOCK: "1",
        INLINE_SIDECAR_TEST_ALLOW_MOCK: "1",
      },
      stdio: ["ignore", "pipe", "pipe"],
    })
    const logs = collectOutput(sidecar)

    const auth = { "x-hermes-sidecar-token": token }
    try {
      await waitForConnected(port, token, sidecar, logs)

      const health = await post(port, "/healthz", {}, auth)
      expect(health.status).toBe(200)
      expect(health.body).toMatchObject({
        ok: true,
        result: {
          connected: true,
          meId: "999",
          meUsername: "mock_inline_bot",
          baseUrl: "http://redacted:redacted@127.0.0.1/mock-inline?token=redacted&safe=1",
        },
      })
      expect(JSON.stringify(health.body)).not.toContain("query-secret")
      expect(JSON.stringify(health.body)).not.toContain("user:pass")

      const sent = await post(port, "/send", {
        target: { chatId: "123" },
        text: "hello",
        replyToMsgId: "7",
        parseMarkdown: false,
        sendMode: "silent",
        actions: {
          rows: [{
            actions: [{ id: "ok", text: "OK", callback: "ok" }],
          }],
        },
      }, auth)
      expect(sent.status).toBe(200)
      expect(resultOf(sent.body)).toMatchObject({ messageId: "9001" })

      const media = await post(port, "/send", {
        target: { userId: "42" },
        text: "caption",
        media: { kind: "photo", photoId: "701" },
      }, auth)
      expect(media.status).toBe(200)
      expect(resultOf(media.body)).toMatchObject({ messageId: "9002" })

      const voiceMedia = await post(port, "/send", {
        target: { userId: "42" },
        media: { kind: "voice", voiceId: "702" },
      }, auth)
      expect(voiceMedia.status).toBe(200)
      expect(resultOf(voiceMedia.body)).toMatchObject({ messageId: "9003" })

      await expectOk(post(port, "/edit", {
        target: { chatId: "123" },
        messageId: "9001",
        text: "updated",
      }, auth))
      await expectOk(post(port, "/delete", {
        target: { chatId: "123" },
        messageId: "9001",
      }, auth))
      // Stale experimental flags also use ordinary typing after timeline removal.
      for (const experimentalAgentActivity of [undefined, false, true]) {
        for (const state of ["start", "stop"]) {
          await expectOk(post(port, "/typing", {
            target: { chatId: "123" }, state, experimentalAgentActivity,
          }, auth))
        }
      }
      const typingHealth = await post(port, "/healthz", {}, auth)
      const typingCalls = (resultOf(typingHealth.body).diagnostics as {
        calls: Array<{ method: string; params?: { typing?: boolean } }>
      }).calls
      expect(typingCalls.filter((call) => call.method === "sendTyping").map((call) => call.params?.typing))
        .toEqual([true, false, true, false, true, false])
      expect(typingCalls.filter((call) => call.method === "invoke:SEND_COMPOSE_ACTION")).toHaveLength(0)
      await expectOk(post(port, "/presence", {
        target: { userId: "42" },
        kind: "running",
        comment: "working",
      }, auth))

      const photoPath = path.join(dir, "photo.png")
      await writeFile(photoPath, Buffer.from("fake image"))
      const attachment = await post(port, "/send-attachment", {
        target: { chatId: "123" },
        path: photoPath,
        kind: "photo",
        caption: "attached",
        parseMarkdown: false,
        replyToMsgId: "8",
        mimeType: "image/png",
      }, auth)
      expect(attachment.status).toBe(200)
      expect(resultOf(attachment.body)).toMatchObject({
        messageId: "9004",
        fileUniqueId: "mock-file-7001",
      })

      const voicePath = path.join(dir, "voice.ogg")
      await writeFile(voicePath, Buffer.from("fake voice"))
      const voiceAttachment = await post(port, "/send-attachment", {
        target: { chatId: "123" },
        path: voicePath,
        kind: "voice",
        mimeType: "audio/ogg",
        sendMode: "silent",
      }, auth)
      expect(voiceAttachment.status).toBe(200)
      expect(resultOf(voiceAttachment.body)).toMatchObject({
        messageId: "9005",
        fileUniqueId: "mock-file-7002",
      })

      const healthAfterAttachments = await post(port, "/healthz", {}, auth)
      const attachmentDiagnostics = resultOf(healthAfterAttachments.body).diagnostics as {
        calls: Array<{ method: string; params?: Record<string, unknown> }>
      }
      expect(attachmentDiagnostics.calls).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            method: "sendMessage",
            params: expect.objectContaining({ text: "hello", sendMode: "silent" }),
          }),
          expect.objectContaining({
            method: "sendMessage",
            params: expect.objectContaining({
              media: { kind: "photo", photoId: "7001" },
              parseMarkdown: false,
            }),
          }),
          expect.objectContaining({
            method: "sendMessage",
            params: expect.objectContaining({ media: { kind: "voice", voiceId: "7002" } }),
          }),
          expect.objectContaining({
            method: "sendMessage",
            params: expect.objectContaining({ media: { kind: "voice", voiceId: "702" } }),
          }),
        ]),
      )
      const directVoiceCall = attachmentDiagnostics.calls.find((call) => {
        const media = call.params?.media as Record<string, unknown> | undefined
        return media?.kind === "voice" && media.voiceId === "702"
      })
      expect(directVoiceCall?.params).not.toHaveProperty("parseMarkdown")

      const chat = await post(port, "/chat", { target: { chatId: "123" } }, auth)
      expect(chat.status).toBe(200)
      expect(resultOf(chat.body)).toMatchObject({
        chatId: "123",
        title: "Mock chat 123",
        pinnedMessageIds: ["8805", "8801"],
        anchorMessage: expect.objectContaining({
          id: "8801",
          message: "mock pinned message",
          sender: { id: "111", firstName: "Ada", lastName: "Lovelace", username: "ada" },
        }),
      })

      const directChat = await post(port, "/chat", { target: { userId: "42" } }, auth)
      expect(directChat.status).toBe(200)
      expect(resultOf(directChat.body)).toEqual({ id: "42", title: "Grace Hopper", type: "dm" })

      const replyThread = await post(port, "/chat", { target: { chatId: "456" } }, auth)
      expect(replyThread.status).toBe(200)
      expect(resultOf(replyThread.body)).toMatchObject({
        chatId: "456",
        title: "Mock reply thread 456",
        parentChatId: "123",
        parentMessageId: "9001",
        lastMsgId: "9002",
        dialog: expect.objectContaining({ followMode: 1 }),
        dialogFollowMode: "1",
        untitled: true,
        pinnedMessageIds: ["8805", "8801"],
      })

      const follow = await post(port, "/follow-mode", {
        target: { chatId: "456" },
        mode: "following",
      }, auth)
      expect(follow.status).toBe(200)
      expect(resultOf(follow.body)).toEqual({ mode: "following" })

      const unfollow = await post(port, "/follow-mode", {
        target: { userId: "42" },
        mode: "unfollowed",
      }, auth)
      expect(unfollow.status).toBe(200)
      expect(resultOf(unfollow.body)).toEqual({ mode: "unfollowed" })

      const invalidFollowMode = await post(port, "/follow-mode", {
        target: { chatId: "456" },
        mode: "automatic",
      }, auth)
      expect(invalidFollowMode.status).toBe(400)
      expect(invalidFollowMode.body).toMatchObject({ ok: false, errorKind: "bad_format" })

      const answerBotSettings = await post(port, "/answer-bot-settings", {
        requestId: "18446744073709551615",
        response: {
          result: {
            oneofKind: "problem",
            problem: { code: 4, message: "test response" },
          },
        },
      }, auth)
      expect(answerBotSettings.status).toBe(200)
      expect(resultOf(answerBotSettings.body)).toEqual({})

      const oversizedBotSettingsRequestId = await post(port, "/answer-bot-settings", {
        requestId: "18446744073709551616",
        response: {
          result: {
            oneofKind: "problem",
            problem: { code: 4, message: "test response" },
          },
        },
      }, auth)
      expect(oversizedBotSettingsRequestId.status).toBe(400)
      expect(oversizedBotSettingsRequestId.body).toMatchObject({ ok: false, errorKind: "bad_format" })

      const messages = await post(port, "/messages", {
        target: { chatId: "123" },
        messageIds: ["9002", "9001", "9002"],
      }, auth)
      expect(messages.status).toBe(200)
      expect(resultOf(messages.body).messages).toEqual([
        expect.objectContaining({
          id: "9002",
          message: "mock message 9002",
          sender: { id: "111", firstName: "Ada", lastName: "Lovelace", username: "ada" },
        }),
        expect.objectContaining({ id: "9001", message: "mock message 9001" }),
      ])

      for (const messageIds of [
        "9001",
        [],
        ["not-an-id"],
        ["-1"],
        ["9223372036854775808"],
        Array.from({ length: 101 }, () => "9001"),
      ]) {
        const invalid = await post(port, "/messages", {
          target: { chatId: "123" },
          messageIds,
        }, auth)
        expect(invalid.status).toBe(400)
        expect(invalid.body).toMatchObject({ ok: false, errorKind: "bad_format" })
      }

      const history = await post(port, "/history", {
        target: { chatId: "123" },
        limit: 2,
      }, auth)
      expect(history.status).toBe(200)
      expect(resultOf(history.body).messages).toEqual([
        expect.objectContaining({
          id: "8700",
          message: "mock history server-first",
          sender: { id: "111", firstName: "Ada", lastName: "Lovelace", username: "ada" },
        }),
        expect.objectContaining({ id: "8801", message: "mock history server-second" }),
      ])

      const search = await post(port, "/search", {
        target: { chatId: "123" },
        query: "deploy",
        limit: 2,
        offsetId: "8801",
      }, auth)
      expect(search.status).toBe(200)
      expect(resultOf(search.body).messages).toEqual([
        expect.objectContaining({
          id: "8802",
          message: "mock search first deploy",
          sender: { id: "111", firstName: "Ada", lastName: "Lovelace", username: "ada" },
        }),
        expect.objectContaining({ id: "8702", message: "mock search second deploy" }),
      ])

      const addReaction = await post(port, "/reaction", {
        target: { chatId: "123" },
        messageId: "9001",
        emoji: "ok",
      }, auth)
      expect(addReaction.status).toBe(200)
      expect(resultOf(addReaction.body)).toMatchObject({ messageId: "9001", emoji: "ok", removed: false })

      const removeReaction = await post(port, "/reaction", {
        target: { chatId: "123" },
        messageId: "9001",
        emoji: "ok",
        remove: true,
      }, auth)
      expect(removeReaction.status).toBe(200)
      expect(resultOf(removeReaction.body)).toMatchObject({ messageId: "9001", emoji: "ok", removed: true })

      // Without the mode the server reads "latest" and rejects any anchor.
      await expectOk(post(port, "/history", { target: { chatId: "123" }, anchorId: "50", limit: 4 }, auth))
      await expectOk(post(port, "/history", { target: { chatId: "123" }, limit: 4 }, auth))
      const historyCalls = (resultOf((await post(port, "/healthz", {}, auth)).body).diagnostics as {
        calls: Array<{ method: string; params?: { getChatHistory?: Record<string, unknown> } }>
      }).calls.filter((call) => call.method === "invoke:GET_CHAT_HISTORY").slice(-2)
      expect(historyCalls[0]?.params?.getChatHistory).toMatchObject({ mode: 4, anchorId: "50", includeAnchor: true })
      expect(historyCalls[1]?.params?.getChatHistory).not.toHaveProperty("mode")

      const reactions = await post(port, "/reactions", {
        target: { chatId: "123" },
        messageId: "9001",
      }, auth)
      expect(reactions.status).toBe(200)
      expect(resultOf(reactions.body).reactions).toMatchObject({
        reactions: [expect.objectContaining({ emoji: "ok", userId: "222" })],
      })

      const pin = await post(port, "/pin", {
        target: { chatId: "123" },
        messageId: "9001",
      }, auth)
      expect(pin.status).toBe(200)
      expect(resultOf(pin.body)).toMatchObject({ messageId: "9001", unpinned: false })

      const unpin = await post(port, "/pin", {
        target: { chatId: "123" },
        messageId: "9001",
        unpin: true,
      }, auth)
      expect(unpin.status).toBe(200)
      expect(resultOf(unpin.body)).toMatchObject({ messageId: "9001", unpinned: true })

      const pins = await post(port, "/pins", {
        target: { chatId: "123" },
      }, auth)
      expect(pins.status).toBe(200)
      expect(resultOf(pins.body)).toMatchObject({
        chatId: "123",
        pinnedMessageIds: ["8805", "8801"],
        anchorMessage: expect.objectContaining({ id: "8801" }),
      })

      const subthread = await post(port, "/create-subthread", {
        parentChatId: "123",
        parentMessageId: "9001",
        title: "Spec thread",
      }, auth)
      expect(subthread.status).toBe(200)
      expect(resultOf(subthread.body)).toMatchObject({ chatId: "321" })

      const topLevelChat = await post(port, "/create-chat", {
        title: "Private planning",
        description: "Plan privately",
        isPublic: false,
        participantUserIds: ["42", "43", "42"],
      }, auth)
      expect(topLevelChat.status).toBe(200)
      expect(resultOf(topLevelChat.body)).toMatchObject({
        chatId: "322",
        chat: {
          id: "322",
          title: "Private planning",
          isPublic: false,
        },
        dialog: { chatId: "322" },
      })

      const publicSpaceChat = await post(port, "/create-chat", {
        title: "Space launch",
        spaceId: "77",
        isPublic: true,
        participantUserIds: [],
      }, auth)
      expect(publicSpaceChat.status).toBe(200)
      expect(resultOf(publicSpaceChat.body)).toMatchObject({
        chatId: "322",
        chat: {
          title: "Space launch",
          spaceId: "77",
          isPublic: true,
        },
      })

      for (const spaceId of [undefined, "77"]) {
        for (const participants of [undefined, []]) {
          await expectOk(post(port, "/create-chat", {
            title: "Connected account only",
            ...(spaceId ? { spaceId } : {}),
            ...(participants ? { participantUserIds: participants } : {}),
          }, auth))
        }
      }

      const publicWithoutSpace = await post(port, "/create-chat", {
        title: "Invalid public thread",
        isPublic: true,
        participantUserIds: [],
      }, auth)
      expect(publicWithoutSpace.status).toBe(400)
      expect(publicWithoutSpace.body).toMatchObject({ ok: false, errorKind: "bad_format" })

      const invalidParticipant = await post(port, "/create-chat", {
        title: "Invalid participant thread",
        isPublic: false,
        participantUserIds: ["not-an-id"],
      }, auth)
      expect(invalidParticipant.status).toBe(400)
      expect(invalidParticipant.body).toMatchObject({ ok: false, errorKind: "bad_format" })

      await expectOk(post(port, "/answer-action", {
        interactionId: "77",
        toast: "Recorded",
      }, auth))

      const finalHealth = await post(port, "/healthz", {}, auth)
      const diagnostics = resultOf(finalHealth.body).diagnostics
      const createCalls = (diagnostics as {
        calls: Array<{ method: string; params: { createChat?: { title: string; isPublic: boolean; participants: unknown[] } } }>
      }).calls.filter((call) => call.method === "invokeUncheckedRaw:CREATE_CHAT")
      expect(createCalls.map((call) => call.params.createChat?.participants)).toEqual([
        [{ userId: "42" }, { userId: "43" }],
        [],
        ...Array.from({ length: 4 }, () => [{ userId: "999" }]),
      ])
      expect(createCalls.slice(2).every((call) => call.params.createChat?.isPublic === false)).toBe(true)
      const callsJson = JSON.stringify(diagnostics)
      expect(callsJson).toContain("sendMessage")
      expect(callsJson).toContain("uploadFile")
      expect(callsJson).toContain("getChat")
      expect(callsJson).toContain("getMessages")
      expect(callsJson).toContain("answerMessageAction")
      expect(callsJson).toContain("setMyBotCapabilities")
      expect(callsJson).toContain("answerBotChatSettings")
      expect(callsJson).toContain("invoke:GET_CHAT")
      expect(callsJson).toContain("invoke:GET_CHAT_HISTORY")
      expect(callsJson).toContain("invokeUncheckedRaw:SEARCH_MESSAGES")
      expect(callsJson).toContain("invokeUncheckedRaw:ADD_REACTION")
      expect(callsJson).toContain("invokeUncheckedRaw:DELETE_REACTION")
      expect(callsJson).toContain("invokeUncheckedRaw:PIN_MESSAGE")
      expect(callsJson).toContain("invokeUncheckedRaw:CREATE_SUBTHREAD")
      expect(callsJson).toContain("invokeUncheckedRaw:CREATE_CHAT")
      expect(callsJson).toContain("Private planning")
      expect(callsJson).toContain("invokeUncheckedRaw:UPDATE_DIALOG_FOLLOW_MODE")
      expect(callsJson.match(/invokeUncheckedRaw:GET_CHAT_PARTICIPANTS/g)).toHaveLength(1)
    } finally {
      await post(port, "/shutdown", {}, auth).catch(() => undefined)
      sidecar.kill("SIGTERM")
      await waitForExit(sidecar, 2_000)
    }
  })

  it.each([null, "", "not-an-id"])("rejects a private default with an unavailable or malformed connected identity (%j)", async (identity) => {
    const dir = await tempDir()
    const outdir = path.join(dir, "bundle")
    buildSidecarBundle(outdir)
    // Replace only the mock SDK's GET_ME response at the external boundary.
    // The connection loop, HTTP parser and CREATE_CHAT handler stay intact.
    const entry = path.join(outdir, "index.mjs")
    const bundle = readFileSync(entry, "utf8")
    const mockUser = 'user: { id: 999n, username: "mock_inline_bot" }'
    expect(bundle.split(mockUser)).toHaveLength(2)
    writeFileSync(entry, bundle.replace(mockUser, `user: { id: ${JSON.stringify(identity)}, username: "mock_inline_bot" }`))
    const port = await getOpenPort()
    const token = "runtime-token"
    const sidecar = spawn(process.execPath, [entry], {
      cwd: dir,
      env: {
        ...process.env,
        INLINE_TOKEN: "fake-inline-token",
        INLINE_BASE_URL: "http://127.0.0.1/mock-inline",
        INLINE_SIDECAR_TOKEN: token,
        INLINE_SIDECAR_PORT: String(port),
        INLINE_SIDECAR_BIND: "127.0.0.1",
        INLINE_STATE_PATH: path.join(dir, "state.json"),
        INLINE_SIDECAR_TEST_MOCK: "1",
        INLINE_SIDECAR_TEST_ALLOW_MOCK: "1",
      },
      stdio: ["ignore", "pipe", "pipe"],
    })
    const logs = collectOutput(sidecar)
    const auth = { "x-hermes-sidecar-token": token }
    try {
      if (identity == null) await waitForHttp(port, sidecar, logs)
      else await waitForConnected(port, token, sidecar, logs)
      const result = await post(port, "/create-chat", { title: "Cannot guess an account" }, auth)
      expect(result.status).toBe(identity == null ? 503 : 400)
      expect(result.body).toMatchObject({ ok: false, errorKind: identity == null ? "transient" : "bad_format" })
      const health = await post(port, "/healthz", {}, auth)
      const diagnostics = resultOf(health.body).diagnostics as { calls: Array<{ method: string }> }
      expect(diagnostics.calls.some((call) => call.method === "invokeUncheckedRaw:CREATE_CHAT")).toBe(false)
    } finally {
      await post(port, "/shutdown", {}, auth).catch(() => undefined)
      sidecar.kill("SIGTERM")
      await waitForExit(sidecar, 2_000)
    }
  })

  it("does not make a request that timed out happen twice", async () => {
    const dir = await tempDir()
    const outdir = path.join(dir, "bundle")
    buildSidecarBundle(outdir)
    // The mock SDK records the first send, then loses its result.
    const entry = path.join(outdir, "index.mjs")
    const bundle = readFileSync(entry, "utf8")
    const recordSend = 'this.record("sendMessage", params);'
    expect(bundle.split(recordSend)).toHaveLength(2)
    writeFileSync(entry, bundle.replace(recordSend, `${recordSend}
      if (this.calls.filter((call) => call.method === "sendMessage").length === 1) {
        throw new Error("sendMessage: request failed (timeout)", { cause: Object.assign(new Error("timeout"), { code: "timeout" }) });
      }`))
    // A Bot API that takes a request and never answers, with the wait for it cut short.
    const botApi = http.createServer(() => {})
    await new Promise<void>((resolve) => botApi.listen(0, "127.0.0.1", resolve))
    const botApiPort = (botApi.address() as net.AddressInfo).port
    const shortTimeout = "const timeout = AbortSignal.timeout.bind(AbortSignal); AbortSignal.timeout = () => timeout(50)"
    const port = await getOpenPort()
    const token = "runtime-token"
    const sidecar = spawn(process.execPath, ["--import", `data:text/javascript,${encodeURIComponent(shortTimeout)}`, entry], {
      cwd: dir,
      env: {
        ...process.env,
        INLINE_TOKEN: "fake-inline-token",
        INLINE_BASE_URL: `http://127.0.0.1:${botApiPort}`,
        INLINE_SIDECAR_TOKEN: token,
        INLINE_SIDECAR_PORT: String(port),
        INLINE_SIDECAR_BIND: "127.0.0.1",
        INLINE_STATE_PATH: path.join(dir, "state.json"),
        INLINE_SIDECAR_TEST_MOCK: "1",
        INLINE_SIDECAR_TEST_ALLOW_MOCK: "1",
      },
      stdio: ["ignore", "pipe", "pipe"],
    })
    const logs = collectOutput(sidecar)
    const auth = { "x-hermes-sidecar-token": token }
    try {
      await waitForConnected(port, token, sidecar, logs)

      const lost = await post(port, "/send", { target: { chatId: "123" }, text: "hello", parseMarkdown: true }, auth)
      expect(lost.body).toMatchObject({ ok: false, errorKind: "transient" })
      // Resuming a split answer sends the same fields in another order.
      await expectOk(post(port, "/send", { parseMarkdown: true, text: "hello", target: { chatId: "123" } }, auth))
      await expectOk(post(port, "/send", { target: { chatId: "123" }, text: "hello", parseMarkdown: true }, auth))
      const health = await post(port, "/healthz", {}, auth)
      const { calls } = resultOf(health.body).diagnostics as { calls: Array<{ method: string; params?: { randomId?: string } }> }
      const ids = calls.filter((call) => call.method === "sendMessage").map((call) => call.params?.randomId)
      expect(ids).toHaveLength(3)
      expect(ids[0]).toBeTruthy()
      expect(ids[1]).toBe(ids[0])
      expect(ids[2]).not.toBe(ids[0])

      const created = await post(port, "/create-agent", { name: "Concierge" }, auth)
      expect(created.body).toEqual({
        ok: false,
        errorKind: "unknown",
        error: "Inline didn't answer in time; the action may still have gone through. Check before retrying.",
      })
      const listed = await post(port, "/list-agents", {}, auth)
      expect(listed.body).toMatchObject({ ok: false, errorKind: "transient" })
    } finally {
      await post(port, "/shutdown", {}, auth).catch(() => undefined)
      sidecar.kill("SIGTERM")
      await waitForExit(sidecar, 2_000)
      botApi.closeAllConnections()
      botApi.close()
    }
  })

  it("draws Detailed progress through /activity as silent block-content messages", async () => {
    const dir = await tempDir()
    const outdir = path.join(dir, "bundle")
    buildSidecarBundle(outdir)
    const port = await getOpenPort()
    const token = "runtime-token"
    const sidecar = spawn(process.execPath, [path.join(outdir, "index.mjs")], {
      cwd: dir,
      env: {
        ...process.env,
        INLINE_TOKEN: "fake-inline-token",
        INLINE_BASE_URL: "http://127.0.0.1/mock-inline",
        INLINE_SIDECAR_TOKEN: token,
        INLINE_SIDECAR_PORT: String(port),
        INLINE_SIDECAR_BIND: "127.0.0.1",
        INLINE_STATE_PATH: path.join(dir, "state.json"),
        INLINE_SIDECAR_TEST_MOCK: "1",
        INLINE_SIDECAR_TEST_ALLOW_MOCK: "1",
        // The bot defaults to Friendly; this chat's participation overrides it to Detailed.
        INLINE_SIDECAR_TEST_DEFAULT_OUTPUT_MODE: "friendly",
        INLINE_SIDECAR_TEST_OUTPUT_MODE_OVERRIDE: "detailed",
      },
      stdio: ["ignore", "pipe", "pipe"],
    })
    const logs = collectOutput(sidecar)
    const auth = { "x-hermes-sidecar-token": token }
    try {
      await waitForConnected(port, token, sidecar, logs)
      const target = { chatId: "456" }
      const start = await post(port, "/activity", { target, turnId: "t1", event: { type: "turn.start" }, at: 1_000 }, auth)
      expect(start.status).toBe(200)
      expect(resultOf(start.body)).toEqual({ mode: "detailed" })
      await expectOk(post(port, "/activity", {
        target, turnId: "t1", at: 2_000,
        event: { type: "item", id: "tool:1", state: "running", body: { kind: "command", command: "ls" } },
      }, auth))
      await expectOk(post(port, "/activity", { target, turnId: "t1", at: 3_000, event: { type: "commentary", text: "Looking around" } }, auth))
      await expectOk(post(port, "/activity", { target, turnId: "t1", at: 4_000, event: { type: "turn.end", outcome: "success" } }, auth))
      await expectOk(post(port, "/activity/flush", { target, turnId: "t1" }, auth))

      const invalid = await post(port, "/activity", { target, turnId: "t2", event: { type: "item" } }, auth)
      expect(invalid.status).toBe(400)
      const ignored = await post(port, "/activity", { target, turnId: "never-started", event: { type: "split" } }, auth)
      expect(resultOf(ignored.body)).toEqual({ ignored: true })

      const health = await post(port, "/healthz", {}, auth)
      const calls = (resultOf(health.body).diagnostics as {
        calls: Array<{ method: string; params?: Record<string, Record<string, unknown>> }>
      }).calls
      const methods = calls.map((call) => call.method)
      expect(methods).toContain("invokeRaw:GET_AGENT_SETTINGS")
      expect(methods).toContain("invokeRaw:GET_AGENT_PARTICIPATIONS")
      const sends = calls.filter((call) => call.method === "invokeRaw:SEND_MESSAGE")
      const edits = calls.filter((call) => call.method === "invokeRaw:EDIT_MESSAGE")
      expect(sends).toHaveLength(1)
      expect(edits.length).toBeGreaterThanOrEqual(1)
      const sent = sends[0]!.params!.sendMessage!
      expect(sent.peerId).toEqual({ type: { oneofKind: "chat", chat: { chatId: "456" } } })
      expect(sent.sendMode).toBe(1)
      expect(sent).not.toHaveProperty("parseMarkdown")
      expect(String(sent.message)).toContain("Working")
      expect((sent.blockContent as { blocks: unknown[] }).blocks.length).toBeGreaterThan(0)
      const lastEdit = edits.at(-1)!.params!.editMessage!
      expect(lastEdit.messageId).toBe("9001")
      expect(String(lastEdit.text)).toContain("Worked for 3s")
      expect(String(lastEdit.text)).toContain("Looking around")
      expect(lastEdit).not.toHaveProperty("parseMarkdown")
      const capabilities = calls.find((call) => call.method === "setMyBotCapabilities")?.params as unknown as {
        capabilities: Array<{ kind: number; version: number }>
      }
      // CHAT_SETTINGS and OUTPUT_MODE.
      expect(capabilities.capabilities).toEqual([{ kind: 1, version: 1 }, { kind: 3, version: 1 }])
    } finally {
      await post(port, "/shutdown", {}, auth).catch(() => undefined)
      sidecar.kill("SIGTERM")
      await waitForExit(sidecar, 2_000)
    }
  })

  it("rejects attachments over the configured upload cap before reading them", async () => {
    const dir = await tempDir()
    const outdir = path.join(dir, "bundle")
    buildSidecarBundle(outdir)

    const port = await getOpenPort()
    const token = "runtime-token"
    const sidecar = spawn(process.execPath, [path.join(outdir, "index.mjs")], {
      cwd: dir,
      env: {
        ...process.env,
        INLINE_TOKEN: "fake-inline-token",
        INLINE_BASE_URL: "http://127.0.0.1/mock-inline",
        INLINE_SIDECAR_TOKEN: token,
        INLINE_SIDECAR_PORT: String(port),
        INLINE_SIDECAR_BIND: "127.0.0.1",
        INLINE_STATE_PATH: path.join(dir, "state.json"),
        INLINE_UPLOAD_MAX_MB: "0.000001",
        INLINE_SIDECAR_TEST_MOCK: "1",
        INLINE_SIDECAR_TEST_ALLOW_MOCK: "1",
      },
      stdio: ["ignore", "pipe", "pipe"],
    })
    const logs = collectOutput(sidecar)
    const auth = { "x-hermes-sidecar-token": token }

    try {
      await waitForConnected(port, token, sidecar, logs)

      const relativePath = await post(port, "/send-attachment", {
        target: { chatId: "123" },
        path: "relative.bin",
        kind: "document",
      }, auth)
      expect(relativePath.status).toBe(400)
      expect(relativePath.body).toMatchObject({
        ok: false,
        errorKind: "bad_format",
      })

      const directoryPath = await post(port, "/send-attachment", {
        target: { chatId: "123" },
        path: dir,
        kind: "document",
      }, auth)
      expect(directoryPath.status).toBe(400)
      expect(directoryPath.body).toMatchObject({
        ok: false,
        errorKind: "bad_format",
      })

      const filePath = path.join(dir, "too-large.bin")
      await writeFile(filePath, Buffer.from("abcd"))
      const response = await post(port, "/send-attachment", {
        target: { chatId: "123" },
        path: filePath,
        kind: "document",
      }, auth)
      expect(response.status).toBe(413)
      expect(response.body).toMatchObject({
        ok: false,
        errorKind: "too_long",
      })
      expect(JSON.stringify(response.body)).toContain("attachment exceeds Inline upload cap")

      const health = await post(port, "/healthz", {}, auth)
      const callsJson = JSON.stringify(resultOf(health.body).diagnostics)
      expect(callsJson).not.toContain("uploadFile")
    } finally {
      await post(port, "/shutdown", {}, auth).catch(() => undefined)
      sidecar.kill("SIGTERM")
      await waitForExit(sidecar, 2_000)
    }
  })
})

function buildSidecarBundle(outdir: string) {
  const built = spawnSync("bun", [
    "build",
    "./src/sidecar/index.ts",
    "--outdir",
    outdir,
    "--entry-naming",
    "index.mjs",
    "--target=node",
    "--format=esm",
    "--packages=bundle",
  ], { cwd: packageRoot, encoding: "utf8" })
  expect(built.status, built.stderr || built.stdout).toBe(0)
}

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "inline-hermes-sidecar-"))
  dirs.push(dir)
  return dir
}

function getOpenPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const address = server.address()
      const port = typeof address === "object" && address ? address.port : 0
      server.close((error) => {
        if (error) reject(error)
        else resolve(port)
      })
    })
  })
}

function collectOutput(child: ChildProcessWithoutNullStreams): () => string {
  const chunks: string[] = []
  child.stdout.on("data", (chunk) => chunks.push(String(chunk)))
  child.stderr.on("data", (chunk) => chunks.push(String(chunk)))
  return () => chunks.join("")
}

async function waitForHttp(port: number, sidecar: ChildProcessWithoutNullStreams, logs: () => string): Promise<void> {
  const deadline = Date.now() + 5_000
  while (Date.now() < deadline) {
    if (sidecar.exitCode != null) {
      throw new Error(`sidecar exited with code ${sidecar.exitCode}\n${logs()}`)
    }
    try {
      await post(port, "/healthz", {}, {})
      return
    } catch {
      await sleep(100)
    }
  }
  throw new Error("sidecar did not start listening")
}

async function waitForConnected(port: number, token: string, sidecar: ChildProcessWithoutNullStreams, logs: () => string): Promise<void> {
  const deadline = Date.now() + 5_000
  while (Date.now() < deadline) {
    if (sidecar.exitCode != null) {
      throw new Error(`sidecar exited with code ${sidecar.exitCode}\n${logs()}`)
    }
    try {
      const health = await post(port, "/healthz", {}, { "x-hermes-sidecar-token": token })
      if (health.status === 200 && resultOf(health.body).connected === true) return
    } catch {
      await sleep(100)
    }
  }
  throw new Error("sidecar did not connect")
}

async function expectOk(promise: Promise<{ status: number; body: Record<string, unknown> }>): Promise<void> {
  const response = await promise
  expect(response.status).toBe(200)
  expect(response.body).toMatchObject({ ok: true })
}

function resultOf(body: Record<string, unknown>): Record<string, unknown> {
  const result = body.result
  if (!result || typeof result !== "object" || Array.isArray(result)) {
    throw new Error(`missing result object: ${JSON.stringify(body)}`)
  }
  return result as Record<string, unknown>
}

function post(
  port: number,
  requestPath: string,
  body: unknown,
  headers: Record<string, string | string[]>,
): Promise<{ status: number; body: Record<string, unknown> }> {
  return postRaw(port, requestPath, JSON.stringify(body), headers)
}

function postRaw(
  port: number,
  requestPath: string,
  payload: string,
  headers: Record<string, string | string[]>,
): Promise<{ status: number; body: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: "127.0.0.1",
      port,
      path: requestPath,
      method: "POST",
      headers: {
        "content-type": "application/json; charset=utf-8",
        "content-length": Buffer.byteLength(payload),
        ...headers,
      },
    }, (res) => {
      const chunks: Buffer[] = []
      res.on("data", (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)))
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8")
        try {
          const parsed = text ? JSON.parse(text) as Record<string, unknown> : {}
          resolve({ status: res.statusCode ?? 0, body: parsed })
        } catch (error) {
          reject(error)
        }
      })
    })
    req.on("error", reject)
    req.setTimeout(2_000, () => req.destroy(new Error(`${requestPath} timed out`)))
    req.end(payload)
  })
}

function waitForExit(child: ChildProcessWithoutNullStreams, timeoutMs: number): Promise<boolean> {
  if (child.exitCode != null) return Promise.resolve(true)
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      cleanup()
      resolve(false)
    }, timeoutMs)
    const onExit = () => {
      cleanup()
      resolve(true)
    }
    const cleanup = () => {
      clearTimeout(timer)
      child.off("exit", onExit)
    }
    child.once("exit", onExit)
  })
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
