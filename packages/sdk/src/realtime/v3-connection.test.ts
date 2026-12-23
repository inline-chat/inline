import { afterEach, describe, expect, it } from "vitest"
import { constants, generateKeyPairSync, privateDecrypt, randomBytes } from "node:crypto"
import { gzipSync } from "node:zlib"
import { EventEmitter } from "node:events"
import { WebSocket, WebSocketServer } from "ws"
import {
  InlineProtocolServerSession,
  InlineProtocolAuthorizationInvalidated,
  InlineProtocolSessionRevoked,
  MessageIdGenerator,
  ServiceConstructor,
  acceptObfuscatedClientHeader,
  bytesToHex,
  decodeAbridgedFrame,
  decodeMessageContainer,
  decryptRecordWithMetadata,
  encodeBadServerSalt,
  encodeInlineInvoke,
  encodeInlineUpdate,
  encodeAbridgedPacket,
  encryptRecord,
  serviceConstructor,
  makeRsaPublicKey,
  type EstablishedAuthorizationKey,
  type LoadedServerAuthorizationKey,
  type ObfuscatedServerHeader,
  type ServerAuthorizationKeyRepository,
} from "@inline-chat/protocol/secure"
import {
  AuthBeginResult_Delivery,
  Method,
  RealtimeV3Request,
  RealtimeV3Response,
  RealtimeV3Update,
} from "@inline-chat/protocol/core"
import {
  FrameInbox,
  InlineProtocolV3Connection,
  InlineProtocolV3Error,
  inlineProtocolServerTimeOffsetMilliseconds,
  setInlineProtocolServerTimeOffsetMilliseconds,
  temporaryAuthorizationNeedsRotation,
  type InlineProtocolPublicKey,
} from "./v3-connection.js"
import { InlineSdkClient } from "../sdk/inline-sdk-client.js"
import { InlineProtocolV3Transport } from "./v3-transport.js"
import type { InlineProtocolV3Credentials } from "./v3-client.js"
import { ProtocolClient } from "./protocol-client.js"
import { TransportError, type Transport } from "./transport.js"
import { AsyncChannel } from "../utils/async-channel.js"

class MemoryAuthorizationKeys implements ServerAuthorizationKeyRepository {
  readonly values = new Map<string, LoadedServerAuthorizationKey>()

  async create(key: EstablishedAuthorizationKey): Promise<"created"> {
    this.values.set(bytesToHex(key.keyId), {
      key: key.key.slice(),
      keyId: key.keyId.slice(),
      temporary: key.temporary,
      expiresAt: key.expiresAt,
      currentServerSalt: key.serverSalt,
    })
    return "created"
  }

  async load(keyId: Uint8Array): Promise<LoadedServerAuthorizationKey | undefined> {
    const value = this.values.get(bytesToHex(keyId))
    return value && {
      ...value,
      key: value.key.slice(),
      keyId: value.keyId.slice(),
      binding: value.binding && { ...value.binding, permanentAuthKeyId: value.binding.permanentAuthKeyId.slice() },
      authorized: value.authorized && { ...value.authorized },
    }
  }

  async bindTemporary(input: {
    temporaryAuthKeyId: Uint8Array
    permanentAuthKeyId: Uint8Array
    temporarySessionId: bigint
    nonce: bigint
    expiresAt: number
    userId: number
    accountSessionId: number
  }): Promise<"created"> {
    const value = this.values.get(bytesToHex(input.temporaryAuthKeyId))!
    value.binding = {
      permanentAuthKeyId: input.permanentAuthKeyId.slice(),
      temporarySessionId: input.temporarySessionId,
      nonce: input.nonce,
      expiresAt: input.expiresAt,
      userId: input.userId,
      accountSessionId: input.accountSessionId,
    }
    return "created"
  }

  async rotateServerSalt(keyId: Uint8Array, serverSalt: bigint): Promise<boolean> {
    const value = this.values.get(bytesToHex(keyId))
    if (!value) return false
    value.previousServerSalt = value.currentServerSalt
    value.currentServerSalt = serverSalt
    return true
  }

  async revoke(): Promise<boolean> { return true }

  authorize(keyId: Uint8Array): void {
    this.values.get(bytesToHex(keyId))!.authorized = { userId: 7, accountSessionId: 11 }
  }
}

const servers: WebSocketServer[] = []

class OpenWebSocketStub extends EventEmitter {
  binaryType = "arraybuffer"
  readyState = WebSocket.OPEN
  bufferedAmount = 0
  readonly sent: Uint8Array[] = []
  closeCalls = 0

  send(data: unknown): void {
    this.sent.push(Uint8Array.from(data as Uint8Array))
  }

  close(): void {
    this.closeCalls += 1
    this.readyState = WebSocket.CLOSED
    this.emit("close", 1000, Buffer.alloc(0))
  }
}

class FailingSendWebSocketStub extends OpenWebSocketStub {
  override send(): void {
    throw new Error("stub send failed")
  }
}

class BackpressuredWebSocketStub extends OpenWebSocketStub {
  override bufferedAmount = 32 * 1024 * 1024
}

const testAuthorization = () => ({
  key: new Uint8Array(256).fill(0x31),
  keyId: new Uint8Array(8).fill(0x41),
  serverSalt: 7n,
  temporary: true,
  expiresAt: Math.floor(Date.now() / 1_000) + 86_400,
})

describe("temporary authorization rotation boundary", () => {
  const expiresAt = 2_000_086_400
  const boundary = expiresAt * 1_000 - 86_400_000 * 0.8

  it("rotates at exactly 80% of the fixed lifetime", () => {
    expect(temporaryAuthorizationNeedsRotation(expiresAt, boundary - 1)).toBe(false)
    expect(temporaryAuthorizationNeedsRotation(expiresAt, boundary)).toBe(true)
  })

  it("uses authenticated monotonic time rather than a local wall-clock jump", () => {
    expect(temporaryAuthorizationNeedsRotation(expiresAt, boundary - 1)).toBe(false)
    // A local wall clock can jump by hours; the authenticated sample remains before the boundary.
    expect(temporaryAuthorizationNeedsRotation(expiresAt, boundary - 1)).toBe(false)
    expect(temporaryAuthorizationNeedsRotation(expiresAt, boundary + 1)).toBe(true)
  })

  it("permits only the cached-key health probe after the boundary", async () => {
    const socket = new OpenWebSocketStub()
    const connection = await InlineProtocolV3Connection.connect({
      url: "ws://inline.test/realtime/v3",
      rsaPublicKeys: [],
      authorization: {
        ...testAuthorization(),
        expiresAt: Math.floor(Date.now() / 1_000) + 1,
      },
      webSocketFactory: () => socket as unknown as WebSocket,
    })

    await expect(connection.ping()).rejects.toMatchObject({ code: "rotation-due" })
    const probe = connection.probeTemporaryAuthorization()
    expect(socket.sent).toHaveLength(2)
    await connection.close()
    await expect(probe).rejects.toMatchObject({ code: "closed" })
  })
})

afterEach(async () => {
  for (const server of servers.splice(0)) {
    for (const client of server.clients) client.terminate()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})

const testServer = async (options: {
  carrierRpcErrorCode?: number
  applicationRpcErrorCode?: number
  /** Compress large results and answer GET_ME with a large, compressible user. */
  gzipResults?: boolean
  invalidateAfterMutation?: boolean
  interruptRecoveryBootstrap?: boolean
  /** Server clock minus the real clock, to simulate a device whose clock is wrong. */
  serverClockSkewMilliseconds?: number
} = {}): Promise<{
  url: string
  publicKeys: InlineProtocolPublicKey[]
  pushUpdate: (update: RealtimeV3Update) => void
  stats: { framesReceived: number; gzipped: number; connections: number; mutations: number; retainedPendingBytes: () => number }
  resetTemporaryStore: () => void
  forgetPermanentAuthority: () => void
  closeActive: (reason: string) => void
}> => {
  const pair = generateKeyPairSync("rsa", { modulusLength: 2048, publicExponent: 65537 })
  const jwk = pair.publicKey.export({ format: "jwk" })
  const profile = makeRsaPublicKey(
    Uint8Array.from(Buffer.from(jwk.n!, "base64url")),
    Uint8Array.from(Buffer.from(jwk.e!, "base64url")),
  )
  const keys = new MemoryAuthorizationKeys()
  let interruptNextBootstrap = false
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 })
  const active: Array<{
    socket: WebSocket
    session: InlineProtocolServerSession
    carrier: () => ObfuscatedServerHeader | undefined
  }> = []
  servers.push(server)
  const stats = {
    framesReceived: 0,
    connections: 0,
    mutations: 0,
    gzipped: 0,
    retainedPendingBytes: () => active.at(-1)?.session.retainedPendingMessageBytes ?? 0,
  }
  server.on("connection", (socket) => {
    stats.connections += 1
    let carrier: ObfuscatedServerHeader | undefined
    let queue = Promise.resolve()
    const session = new InlineProtocolServerSession({
      rsaKeys: [{
        ...profile,
        rawDecrypt: (ciphertext) => Uint8Array.from(privateDecrypt({
          key: pair.privateKey,
          padding: constants.RSA_NO_PADDING,
        }, ciphertext)),
      }],
      authorizationKeys: keys,
      replay: {
        claim: async () => ({ kind: "claimed" }),
        complete: async ({ resultBody }) => ({ kind: "completed", resultBody }),
        dropAnswer: async () => "unknown",
        forgetAnswer: async () => {},
      },
      application: {
        dispatch: async ({ payload, authorization }) => {
          const application = RealtimeV3Request.fromBinary(payload)
          if (application.body.oneofKind === "authBegin") {
            return { kind: "result", payload: RealtimeV3Response.toBinary({
              body: { oneofKind: "authBegin", authBegin: {
                challengeId: new Uint8Array(32).fill(7),
                delivery: AuthBeginResult_Delivery.EMAIL,
                expiresAt: 1_700_000_600n,
                retryAfterSeconds: 60,
              } },
            }) }
          }
          if (application.body.oneofKind === "authComplete") {
            keys.authorize(authorization.authKeyId)
            return { kind: "result", payload: RealtimeV3Response.toBinary({
              body: { oneofKind: "authComplete", authComplete: {
                state: { oneofKind: "authorized", authorized: { accountSessionId: 11n } },
              } },
            }) }
          }
          if (application.body.oneofKind === "rpc") {
            if (application.body.rpc.method === Method.DELETE_CHAT && options.invalidateAfterMutation) {
              stats.mutations += 1
              socket.close(4401, "authorization_unavailable")
              return { kind: "error", code: 500, message: "result lost after execution" }
            }
            if (application.body.rpc.method === Method.DELETE_CHAT && options.applicationRpcErrorCode !== undefined) {
              return { kind: "result", payload: RealtimeV3Response.toBinary({
                body: { oneofKind: "rpcError", rpcError: {
                  reqMsgId: 0n,
                  errorCode: 4,
                  message: "ordinary application error",
                  code: options.applicationRpcErrorCode,
                  retryAfterSeconds: 0,
                } },
              }) }
            }
            if (application.body.rpc.method === Method.DELETE_CHAT && options.carrierRpcErrorCode !== undefined) {
              return { kind: "error", code: options.carrierRpcErrorCode, message: "carrier error" }
            }
            const result = application.body.rpc.method === Method.GET_ME
              ? { oneofKind: "getMe" as const, getMe: { user: options.gzipResults
                ? { id: 7n, firstName: "Inline ".repeat(600) }
                : { id: 7n } } }
              : { oneofKind: undefined }
            return { kind: "result", payload: RealtimeV3Response.toBinary({
              body: { oneofKind: "rpcResult", rpcResult: {
                reqMsgId: 0n,
                result,
              } },
            }) }
          }
          return { kind: "error", code: 400, message: "unexpected request" }
        },
      },
      randomBytes: (length) => Uint8Array.from(randomBytes(length)),
      nowMilliseconds: () => Date.now() + (options.serverClockSkewMilliseconds ?? 0),
      gunzip: () => { throw new Error("not used") },
      carrierProfile: "websocket",
      dc: 1,
      ...(options.gzipResults ? {
        gzip: (data: Uint8Array) => {
          stats.gzipped += 1
          return Uint8Array.from(gzipSync(data))
        },
        compressResult: () => true,
      } : {}),
    })
    active.push({ socket, session, carrier: () => carrier })
    socket.on("message", (data) => {
      queue = queue.then(async () => {
        const frame = new Uint8Array(data as Buffer)
        if (!carrier) {
          carrier = acceptObfuscatedClientHeader(frame, 1)
          return
        }
        const decoded = decodeAbridgedFrame(carrier.inbound.process(frame))
        if (decoded.kind !== "packet") throw new Error("unexpected quick ACK")
        stats.framesReceived += 1
        if (interruptNextBootstrap && decoded.payload.subarray(0, 8).every((byte) => byte === 0)) {
          interruptNextBootstrap = false
          socket.close(1012, "rolling restart during replacement handshake")
          return
        }
        const responses = await session.receive(decoded.payload)
        for (const response of responses) {
          if (socket.readyState === WebSocket.OPEN) socket.send(carrier.outbound.process(encodeAbridgedPacket(response)))
        }
      }).catch((error) => {
        socket.close(error instanceof InlineProtocolAuthorizationInvalidated || error instanceof InlineProtocolSessionRevoked ? 4401 : 1011,
          error instanceof InlineProtocolSessionRevoked ? "session_revoked_confirmed" : "authorization_unavailable")
      })
    })
  })
  await new Promise<void>((resolve) => server.once("listening", resolve))
  const address = server.address()
  if (!address || typeof address === "string") throw new Error("test server did not bind TCP")
  return {
    url: `ws://127.0.0.1:${address.port}`,
    publicKeys: [{
      modulus: Buffer.from(profile.modulus).toString("base64url"),
      exponent: Buffer.from(profile.exponent).toString("base64url"),
      fingerprint: profile.fingerprint.toString(),
    }],
    stats,
    resetTemporaryStore: () => {
      interruptNextBootstrap = options.interruptRecoveryBootstrap === true
      for (const [id, key] of keys.values) if (key.temporary) keys.values.delete(id)
      // Restart loses both RAM keys and live sockets. The next cached-key probe hits unknown-key.
      for (const connection of active) connection.socket.close(1012, "restart")
    },
    forgetPermanentAuthority: () => {
      for (const [id, key] of keys.values) if (!key.temporary) keys.values.delete(id)
    },
    closeActive: (reason) => { active.at(-1)!.socket.close(4401, reason) },
    pushUpdate: (update) => {
      const target = active.at(-1)
      const carrier = target?.carrier()
      if (!target || !carrier) throw new Error("test connection is not ready")
      const record = target.session.sendApplicationUpdate(RealtimeV3Update.toBinary(update))
      target.socket.send(carrier.outbound.process(encodeAbridgedPacket(record)))
    },
  }
}

const authenticatedTestConnection = async (
  fixture: Awaited<ReturnType<typeof testServer>>,
  options: Partial<Parameters<typeof InlineProtocolV3Connection.connect>[0]> = {},
) => {
  const permanent = await InlineProtocolV3Connection.connect({
    url: fixture.url,
    rsaPublicKeys: fixture.publicKeys,
  })
  const challenge = await permanent.authBegin({ identifier: { oneofKind: "email", email: "v3@example.com" } })
  await permanent.authComplete({ challengeId: challenge.challengeId, code: "123456" })
  const connection = await InlineProtocolV3Connection.connect({
    url: fixture.url,
    rsaPublicKeys: fixture.publicKeys,
    temporary: true,
    ...options,
  })
  await connection.bindTemporary(permanent.authorization)
  return { permanent, connection }
}

describe("InlineProtocolV3Connection", () => {
  for (const [label, skew] of [["slow", 10 * 60_000], ["fast", -10 * 60_000]] as const) {
    it(`logs in, reconnects with a cached key, and calls RPCs when the device clock is 10 minutes ${label}`, async () => {
      setInlineProtocolServerTimeOffsetMilliseconds(undefined)
      try {
        const fixture = await testServer({ serverClockSkewMilliseconds: skew })
        const { permanent, connection } = await authenticatedTestConnection(fixture)
        await expect(connection.callRpc({ method: Method.GET_ME, input: { oneofKind: undefined } }))
          .resolves.toMatchObject({ oneofKind: "getMe" })
        // The handshake and every authenticated reply taught the process the server time.
        expect(Math.abs(inlineProtocolServerTimeOffsetMilliseconds()! - skew)).toBeLessThan(5_000)
        const authorization = connection.authorization
        await connection.close()

        // A cached-key reconnect starts from the learned offset rather than the device clock.
        const cached = await InlineProtocolV3Connection.connect({
          url: fixture.url, rsaPublicKeys: fixture.publicKeys, authorization,
        })
        await expect(cached.callRpc({ method: Method.GET_ME, input: { oneofKind: undefined } }))
          .resolves.toMatchObject({ oneofKind: "getMe" })
        await cached.close()

        // A process that never learned the offset resyncs from the server's 16/17 and resends,
        // keeping every concurrent request in sequence order through the correction.
        setInlineProtocolServerTimeOffsetMilliseconds(undefined)
        const fresh = await InlineProtocolV3Connection.connect({
          url: fixture.url, rsaPublicKeys: fixture.publicKeys, authorization,
        })
        const calls = Array.from({ length: 5 }, () =>
          fresh.callRpc({ method: Method.GET_ME, input: { oneofKind: undefined } }))
        for (const result of await Promise.all(calls)) expect(result).toMatchObject({ oneofKind: "getMe" })
        expect(Math.abs(inlineProtocolServerTimeOffsetMilliseconds()! - skew)).toBeLessThan(5_000)
        await fresh.close()
        await permanent.close()
      } finally {
        setInlineProtocolServerTimeOffsetMilliseconds(undefined)
      }
    }, 30_000)
  }

  it("bounds queued inbound bytes and discards them on terminal failure", async () => {
    const inbox = new FrameInbox(4)
    inbox.push(Uint8Array.of(1, 2, 3))
    expect(() => inbox.push(Uint8Array.of(4, 5))).toThrow("inbound buffer exceeded")
    inbox.fail(new Error("closed"))
    await expect(inbox.next()).rejects.toThrow("closed")
  })

  it("logs in with a permanent key, binds a temporary key, and invokes an RPC", async () => {
    const fixture = await testServer()
    const permanent = await InlineProtocolV3Connection.connect({
      url: fixture.url,
      rsaPublicKeys: fixture.publicKeys,
    })
    const challenge = await permanent.authBegin({
      identifier: { oneofKind: "email", email: "v3@example.com" },
    })
    expect(challenge.challengeId).toEqual(new Uint8Array(32).fill(7))
    const completion = await permanent.authComplete({ challengeId: challenge.challengeId, code: "123456" })
    expect(completion.state.oneofKind).toBe("authorized")

    const temporary = await InlineProtocolV3Connection.connect({
      url: fixture.url,
      rsaPublicKeys: fixture.publicKeys,
      temporary: true,
    })
    await temporary.bindTemporary(permanent.authorization)
    await expect(temporary.callRpc({ method: Method.GET_ME, input: { oneofKind: undefined } })).resolves.toEqual({
      oneofKind: "getMe",
      getMe: { user: { id: 7n } },
    })
    // Omitted fields take proto defaults instead of failing to encode.
    await expect(temporary.callRpc({ method: Method.GET_CHATS, input: { oneofKind: "getChats", getChats: {} } }))
      .resolves.toEqual({ oneofKind: undefined })

    expect(permanent.authorization.temporary).toBe(false)
    expect(temporary.authorization.temporary).toBe(true)
    await temporary.close()
    await permanent.close()
  }, 30_000)

  it("keeps a carrier deadline request-local and the V3 session connected", async () => {
    const fixture = await testServer({ carrierRpcErrorCode: 504 })
    const permanent = await InlineProtocolV3Connection.connect({
      url: fixture.url,
      rsaPublicKeys: fixture.publicKeys,
    })
    const challenge = await permanent.authBegin({ identifier: { oneofKind: "email", email: "v3@example.com" } })
    await permanent.authComplete({ challengeId: challenge.challengeId, code: "123456" })
    const connection = await InlineProtocolV3Connection.connect({
      url: fixture.url,
      rsaPublicKeys: fixture.publicKeys,
      temporary: true,
    })
    await connection.bindTemporary(permanent.authorization)

    await expect(connection.callRpc({ method: Method.DELETE_CHAT, input: { oneofKind: "deleteChat", deleteChat: {} } }))
      .rejects.toMatchObject({ code: "commit-outcome-unknown" })
    await expect(connection.callRpc({ method: Method.GET_ME, input: { oneofKind: undefined } })).resolves.toEqual({
      oneofKind: "getMe",
      getMe: { user: { id: 7n } },
    })

    await connection.close()
    await permanent.close()
  }, 30_000)

  it("keeps a carrier pre-execution rejection request-local and the V3 session connected", async () => {
    const fixture = await testServer({ carrierRpcErrorCode: 503 })
    const permanent = await InlineProtocolV3Connection.connect({
      url: fixture.url,
      rsaPublicKeys: fixture.publicKeys,
    })
    const challenge = await permanent.authBegin({ identifier: { oneofKind: "email", email: "v3@example.com" } })
    await permanent.authComplete({ challengeId: challenge.challengeId, code: "123456" })
    const connection = await InlineProtocolV3Connection.connect({
      url: fixture.url,
      rsaPublicKeys: fixture.publicKeys,
      temporary: true,
    })
    await connection.bindTemporary(permanent.authorization)

    await expect(connection.callRpc({ method: Method.DELETE_CHAT, input: { oneofKind: "deleteChat", deleteChat: {} } }))
      .rejects.toMatchObject({ code: "rejected-before-execution" })
    await expect(connection.callRpc({ method: Method.GET_ME, input: { oneofKind: undefined } })).resolves.toEqual({
      oneofKind: "getMe",
      getMe: { user: { id: 7n } },
    })

    await connection.close()
    await permanent.close()
  }, 30_000)

  it("keeps a protobuf application 504 as an ordinary V3 result", async () => {
    const fixture = await testServer({ applicationRpcErrorCode: 504 })
    const permanent = await InlineProtocolV3Connection.connect({
      url: fixture.url,
      rsaPublicKeys: fixture.publicKeys,
    })
    const challenge = await permanent.authBegin({ identifier: { oneofKind: "email", email: "v3@example.com" } })
    await permanent.authComplete({ challengeId: challenge.challengeId, code: "123456" })
    const connection = await InlineProtocolV3Connection.connect({
      url: fixture.url,
      rsaPublicKeys: fixture.publicKeys,
      temporary: true,
    })
    await connection.bindTemporary(permanent.authorization)

    await expect(connection.invoke({
      body: { oneofKind: "rpc", rpc: {
        method: Method.DELETE_CHAT,
        input: { oneofKind: "deleteChat", deleteChat: {} },
      } },
    })).resolves.toMatchObject({ body: { oneofKind: "rpcError", rpcError: { code: 504 } } })

    await connection.close()
    await permanent.close()
  }, 30_000)

  it("rejects a pinned RSA fingerprint that does not match the key", async () => {
    const fixture = await testServer()
    const connect = InlineProtocolV3Connection.connect({
      url: fixture.url,
      rsaPublicKeys: [{ ...fixture.publicKeys[0]!, fingerprint: "1" }],
    })
    await expect(connect).rejects.toThrow("fingerprint")
  })

  it("closes a socket when connection startup fails", async () => {
    const socket = new FailingSendWebSocketStub()
    await expect(InlineProtocolV3Connection.connect({
      url: "ws://inline.test/realtime/v3",
      rsaPublicKeys: [],
      authorization: testAuthorization(),
      webSocketFactory: () => socket as unknown as WebSocket,
    })).rejects.toThrow("stub send failed")
    expect(socket.closeCalls).toBe(1)
  })

  it("fails closed instead of growing an already backpressured socket", async () => {
    const socket = new BackpressuredWebSocketStub()
    await expect(InlineProtocolV3Connection.connect({
      url: "ws://inline.test/realtime/v3",
      rsaPublicKeys: [],
      authorization: testAuthorization(),
      webSocketFactory: () => socket as unknown as WebSocket,
    })).rejects.toThrow("outbound buffer exceeded")
    expect(socket.closeCalls).toBe(1)
  })

  it("writes multiple RPCs before the first response completes", async () => {
    const socket = new OpenWebSocketStub()
    const connection = await InlineProtocolV3Connection.connect({
      url: "ws://inline.test/realtime/v3",
      rsaPublicKeys: [],
      authorization: testAuthorization(),
      webSocketFactory: () => socket as unknown as WebSocket,
    })
    expect(socket.sent).toHaveLength(1)

    const requests = Array.from({ length: 3 }, () => connection.callRpc({
      method: Method.GET_ME,
      input: { oneofKind: undefined },
    }))
    expect(socket.sent).toHaveLength(4)

    await connection.close()
    expect((await Promise.allSettled(requests)).every(({ status }) => status === "rejected")).toBe(true)
  })

  it("bounds low-level pending requests after outer callers stop awaiting", async () => {
    const socket = new OpenWebSocketStub()
    const connection = await InlineProtocolV3Connection.connect({
      url: "ws://inline.test/realtime/v3",
      rsaPublicKeys: [],
      authorization: testAuthorization(),
      maxPendingRequests: 2,
      maxPendingRequestBytes: 4 * 1024,
      webSocketFactory: () => socket as unknown as WebSocket,
    })
    const request = { method: Method.GET_ME, input: { oneofKind: undefined } } as const
    const outerDeadline = async () => {
      const pending = connection.callRpc(request)
      return await Promise.race([
        pending.then(() => "settled", () => "settled"),
        new Promise<"outer-timeout">((resolve) => setTimeout(() => resolve("outer-timeout"), 1)),
      ])
    }

    await expect(outerDeadline()).resolves.toBe("outer-timeout")
    await expect(outerDeadline()).resolves.toBe("outer-timeout")
    await expect(connection.callRpc(request)).rejects.toMatchObject({ code: "capacity-exceeded" })
    expect(socket.sent).toHaveLength(3)

    await connection.close()
  })

  it("releases low-level pending capacity when an upload RPC is aborted", async () => {
    const socket = new OpenWebSocketStub()
    const connection = await InlineProtocolV3Connection.connect({
      url: "ws://inline.test/realtime/v3",
      rsaPublicKeys: [],
      authorization: testAuthorization(),
      maxPendingRequests: 1,
      maxPendingRequestBytes: 4 * 1024,
      webSocketFactory: () => socket as unknown as WebSocket,
    })
    const request = { method: Method.GET_ME, input: { oneofKind: undefined } } as const
    const controller = new AbortController()
    const aborted = connection.callRpc(request, controller.signal)
    controller.abort()
    await expect(aborted).rejects.toMatchObject({ name: "AbortError" })

    const admitted = connection.callRpc(request)
    await expect(Promise.race([
      admitted.then(() => "settled", () => "settled"),
      new Promise<"pending">((resolve) => setTimeout(() => resolve("pending"), 1)),
    ])).resolves.toBe("pending")
    await connection.close()
    await expect(admitted).rejects.toMatchObject({ code: "closed" })
  })

  it("keeps the low-level cap effective after ProtocolClient deadlines", async () => {
    const socket = new OpenWebSocketStub()
    const connection = await InlineProtocolV3Connection.connect({
      url: "ws://inline.test/realtime/v3",
      rsaPublicKeys: [],
      authorization: testAuthorization(),
      maxPendingRequests: 2,
      maxPendingRequestBytes: 4 * 1024,
      webSocketFactory: () => socket as unknown as WebSocket,
    })
    const transport = {
      events: new AsyncChannel<never>(),
      start: async () => {},
      stop: async () => {},
      stopConnection: async () => {},
      reconnect: async () => {},
      send: async (message: Parameters<Transport["send"]>[0]) => {
        if (message.body.oneofKind !== "rpcCall") return
        try {
          await connection.invoke({ body: { oneofKind: "rpc", rpc: message.body.rpcCall } })
        } catch (error) {
          if (error instanceof InlineProtocolV3Error && error.code === "capacity-exceeded") {
            throw TransportError.capacityExceeded(error.message)
          }
          throw error
        }
      },
    }
    const client = new ProtocolClient({
      transport,
      getConnectionInit: () => ({ token: "test" }),
      maxPendingRpcRequests: 64,
    })
    ;(client as any).state = "open"
    const request = { method: Method.GET_ME, input: { oneofKind: undefined } } as const

    await expect(client.callRpc(request.method, request.input, {
      timeoutMs: 1,
      reconnectPolicy: "replay-safe",
    })).rejects.toMatchObject({ code: "timeout" })
    await expect(client.callRpc(request.method, request.input, {
      timeoutMs: 1,
      reconnectPolicy: "replay-safe",
    })).rejects.toMatchObject({ code: "timeout" })
    await expect(client.callRpc(request.method, request.input, {
      timeoutMs: 1,
      reconnectPolicy: "replay-safe",
    })).rejects.toMatchObject({ code: "capacity-exceeded" })
    expect(socket.sent).toHaveLength(3)

    await connection.close()
  })

  it("releases pending count and body bytes on result, timeout, and close", async () => {
    const request = { identifier: { oneofKind: "email", email: "x".repeat(256) } } as const
    const bodyBytes = encodeInlineInvoke(RealtimeV3Request.toBinary({
      body: { oneofKind: "authBegin", authBegin: request },
    })).byteLength
    const byteLimit = bodyBytes + 1

    const fixture = await testServer()
    const resultSession = await authenticatedTestConnection(fixture, {
      maxPendingRequests: 4,
      maxPendingRequestBytes: byteLimit,
    })
    const firstResult = resultSession.connection.authBegin(request)
    await expect(resultSession.connection.authBegin(request)).rejects.toMatchObject({
      code: "capacity-exceeded",
      message: expect.stringContaining("body-byte"),
    })
    await expect(firstResult).resolves.toMatchObject({ challengeId: new Uint8Array(32).fill(7) })
    await expect(resultSession.connection.authBegin(request)).resolves.toMatchObject({
      challengeId: new Uint8Array(32).fill(7),
    })
    await resultSession.connection.close()
    await resultSession.permanent.close()

    const timeoutSocket = new OpenWebSocketStub()
    const timeoutConnection = await InlineProtocolV3Connection.connect({
      url: "ws://inline.test/realtime/v3",
      rsaPublicKeys: [],
      authorization: testAuthorization(),
      requestTimeoutMs: 10,
      maxPendingRequests: 4,
      maxPendingRequestBytes: byteLimit,
      webSocketFactory: () => timeoutSocket as unknown as WebSocket,
    })
    await expect(timeoutConnection.authBegin(request)).rejects.toMatchObject({ code: "timeout" })
    await expect(timeoutConnection.authBegin(request)).rejects.toMatchObject({ code: "timeout" })
    await timeoutConnection.close()

    const closeSocket = new OpenWebSocketStub()
    const closeConnection = await InlineProtocolV3Connection.connect({
      url: "ws://inline.test/realtime/v3",
      rsaPublicKeys: [],
      authorization: testAuthorization(),
      maxPendingRequests: 4,
      maxPendingRequestBytes: byteLimit,
      webSocketFactory: () => closeSocket as unknown as WebSocket,
    })
    const pendingClose = closeConnection.authBegin(request)
    await closeConnection.close()
    await expect(pendingClose).rejects.toMatchObject({ code: "closed" })
    await expect(closeConnection.authBegin(request)).rejects.toMatchObject({ code: "closed" })
  })

  it("distinguishes a post-dispatch mutation timeout from a query timeout", async () => {
    const socket = new OpenWebSocketStub()
    const connection = await InlineProtocolV3Connection.connect({
      url: "ws://inline.test/realtime/v3",
      rsaPublicKeys: [],
      authorization: testAuthorization(),
      requestTimeoutMs: 10,
      webSocketFactory: () => socket as unknown as WebSocket,
    })

    await expect(connection.callRpc({
      method: Method.DELETE_CHAT,
      input: { oneofKind: "deleteChat", deleteChat: {} },
    })).rejects.toMatchObject({ code: "commit-outcome-unknown" })
    await expect(connection.callRpc({
      method: Method.GET_ME,
      input: { oneofKind: undefined },
    })).rejects.toMatchObject({ code: "timeout" })

    await connection.close()
  })

  it.each([
    ["manual", "closed"],
    ["authorization_unavailable", "authorization-invalidated"],
    ["session_revoked_confirmed", "session-revoked"],
  ])("keeps mutation outcome unknown on %s while preserving the query error", async (reason, code) => {
    const mutationSocket = new OpenWebSocketStub()
    const mutationConnection = await InlineProtocolV3Connection.connect({
      url: "ws://inline.test/realtime/v3",
      rsaPublicKeys: [],
      authorization: testAuthorization(),
      webSocketFactory: () => mutationSocket as unknown as WebSocket,
    })
    const mutation = mutationConnection.callRpc({
      method: Method.DELETE_CHAT,
      input: { oneofKind: "deleteChat", deleteChat: {} },
    })
    if (reason === "manual") await mutationConnection.close()
    else mutationSocket.emit("close", 4401, Buffer.from(reason))
    await expect(mutation).rejects.toMatchObject({ code: "commit-outcome-unknown" })

    const querySocket = new OpenWebSocketStub()
    const queryConnection = await InlineProtocolV3Connection.connect({
      url: "ws://inline.test/realtime/v3",
      rsaPublicKeys: [],
      authorization: testAuthorization(),
      webSocketFactory: () => querySocket as unknown as WebSocket,
    })
    const query = queryConnection.callRpc({
      method: Method.GET_SPACE,
      input: { oneofKind: "getSpace", getSpace: { spaceId: 7n } },
    })
    if (reason === "manual") await queryConnection.close()
    else querySocket.emit("close", 4401, Buffer.from(reason))
    await expect(query).rejects.toMatchObject({ code })
    await mutationConnection.close()
    await queryConnection.close()
  })

  it.each([
    ["session_revoked_confirmed", "session-revoked"],
    ["authorization_unavailable", "authorization-invalidated"],
    ["session_revoked", "authorization-invalidated"],
    ["", "authorization-invalidated"],
  ])("classifies 4401 reason %s as %s", async (reason, code) => {
    const socket = new OpenWebSocketStub()
    let closed: Error | undefined
    const connection = await InlineProtocolV3Connection.connect({
      url: "ws://inline.test/realtime/v3",
      rsaPublicKeys: [],
      authorization: testAuthorization(),
      webSocketFactory: () => socket as unknown as WebSocket,
      onClose: (error) => { closed = error },
    })

    socket.readyState = WebSocket.CLOSED
    socket.emit("close", 4401, Buffer.from(reason))

    await expect.poll(() => closed).toBeInstanceOf(InlineProtocolV3Error)
    expect(closed).toMatchObject({ code })
    await connection.close()
  })

  it("carries acknowledgements in the next request and invokes at layer 3", async () => {
    const fixture = await testServer({ gzipResults: true })
    const { permanent, connection } = await authenticatedTestConnection(fixture)
    const first = await connection.callRpc({ method: Method.GET_ME, input: { oneofKind: undefined } })
    expect(first.oneofKind === "getMe" && first.getMe.user?.firstName).toBe("Inline ".repeat(600))
    // Layer 3 until servers advertise layer 4, so a gzip-capable server sends it uncompressed.
    expect(fixture.stats.gzipped).toBe(0)
    // The result is retained by the server until acknowledged; no standalone ACK was sent.
    await new Promise((resolve) => setTimeout(resolve, 50))
    const framesAfterFirst = fixture.stats.framesReceived
    expect(fixture.stats.retainedPendingBytes()).toBeGreaterThan(0)
    for (let index = 0; index < 3; index += 1) {
      const result = await connection.callRpc({ method: Method.GET_ME, input: { oneofKind: undefined } })
      expect(result.oneofKind).toBe("getMe")
    }
    await new Promise((resolve) => setTimeout(resolve, 50))
    // One frame per request: each carried the previous result's acknowledgement.
    expect(fixture.stats.framesReceived - framesAfterFirst).toBe(3)
    const retainedBeforeClose = fixture.stats.retainedPendingBytes()
    expect(retainedBeforeClose).toBeGreaterThan(0)
    await connection.close()
    await permanent.close()
  }, 30_000)

  it("recovers the request when the server rejects a whole acknowledgement container", async () => {
    const socket = new OpenWebSocketStub()
    const authorization = testAuthorization()
    const connection = await InlineProtocolV3Connection.connect({
      url: "ws://inline.test/realtime/v3",
      rsaPublicKeys: [],
      authorization,
      webSocketFactory: () => socket as unknown as WebSocket,
    })
    const carrier = acceptObfuscatedClientHeader(socket.sent[0]!, 1)
    const decodeClient = (frame: Uint8Array, salts: bigint[]) => {
      const decoded = decodeAbridgedFrame(carrier.inbound.process(frame))
      if (decoded.kind !== "packet") throw new Error("unexpected quick ACK")
      return decryptRecordWithMetadata(decoded.payload, authorization.key, {
        direction: "client-to-server", validServerSalts: new Set(salts), nowSeconds: Date.now() / 1_000,
      }).fields
    }
    const serverIds = new MessageIdGenerator()
    const deliver = (sessionId: bigint, sequenceNumber: number, body: Uint8Array) => {
      const record = encryptRecord(authorization.key, "server-to-client", {
        serverSalt: 7n, sessionId, messageId: serverIds.next(Date.now(), 1, 1), sequenceNumber, body,
      }, new Uint8Array(12 + ((16 - ((32 + body.length + 12) % 16)) % 16)))
      socket.emit("message", Buffer.from(carrier.outbound.process(encodeAbridgedPacket(record))))
    }
    const first = connection.callRpc({ method: Method.GET_ME, input: { oneofKind: undefined } }).catch(() => undefined)
    const firstRecord = decodeClient(socket.sent[1]!, [7n])
    expect(serviceConstructor(firstRecord.body)).not.toBe(ServiceConstructor.msgContainer)
    deliver(firstRecord.sessionId, 1, encodeInlineUpdate(RealtimeV3Update.toBinary({ message: { payload: { oneofKind: undefined } } })))
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(socket.sent).toHaveLength(2)

    const second = connection.callRpc({ method: Method.GET_ME, input: { oneofKind: undefined } }).catch(() => undefined)
    const containerRecord = decodeClient(socket.sent[2]!, [7n])
    expect(serviceConstructor(containerRecord.body)).toBe(ServiceConstructor.msgContainer)
    const [request, acknowledgement] = decodeMessageContainer(containerRecord.body)
    expect(serviceConstructor(acknowledgement!.body)).toBe(ServiceConstructor.msgsAck)
    expect(request!.messageId < acknowledgement!.messageId && acknowledgement!.messageId < containerRecord.messageId).toBe(true)

    deliver(firstRecord.sessionId, 2, encodeBadServerSalt(containerRecord.messageId, containerRecord.sequenceNumber, 48, 9n))
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(socket.sent).toHaveLength(4)
    const resent = decodeClient(socket.sent[3]!, [9n])
    expect(resent.serverSalt).toBe(9n)
    expect(resent.body).toEqual(request!.body)
    // A resend takes a fresh content sequence number so it stays in order after the original.
    expect(resent.sequenceNumber % 2).toBe(1)
    expect(resent.sequenceNumber).toBeGreaterThan(request!.sequenceNumber)

    await connection.close()
    await Promise.all([first, second])
  })

  it("delivers an unsolicited update while no RPC is in flight", async () => {
    const fixture = await testServer()
    const permanent = await InlineProtocolV3Connection.connect({
      url: fixture.url,
      rsaPublicKeys: fixture.publicKeys,
    })
    const challenge = await permanent.authBegin({
      identifier: { oneofKind: "email", email: "v3@example.com" },
    })
    await permanent.authComplete({ challengeId: challenge.challengeId, code: "123456" })

    let resolveUpdate: ((update: RealtimeV3Update) => void) | undefined
    const received = new Promise<RealtimeV3Update>((resolve) => { resolveUpdate = resolve })
    const temporary = await InlineProtocolV3Connection.connect({
      url: fixture.url,
      rsaPublicKeys: fixture.publicKeys,
      temporary: true,
      onUpdate: (update) => resolveUpdate?.(update),
    })
    await temporary.bindTemporary(permanent.authorization)

    fixture.pushUpdate({ message: { payload: { oneofKind: undefined } } })
    await expect(Promise.race([
      received,
      new Promise((_, reject) => setTimeout(() => reject(new Error("update timed out")), 2_000)),
    ])).resolves.toEqual({ message: { payload: { oneofKind: undefined } } })

    await temporary.close()
    await permanent.close()
  }, 30_000)

  it.each([false, true])("recovers the SDK after temporary-store reset with interrupted replacement=%s", async (interruptRecoveryBootstrap) => {
    const fixture = await testServer({ interruptRecoveryBootstrap })
    const { permanent, connection } = await authenticatedTestConnection(fixture)
    const credentials = { permanent: permanent.authorization, temporary: connection.authorization }
    await connection.close()
    await permanent.close()
    const saved: InlineProtocolV3Credentials[] = []
    const client = new InlineSdkClient({
      inlineProtocol: {
        credentials,
        rsaPublicKeys: fixture.publicKeys,
        realtimeUrl: fixture.url,
        onCredentials: (value) => { saved.push(value) },
      },
    })
    try {
      await client.connect()
      expect(saved).toHaveLength(1)
      fixture.resetTemporaryStore()
      await expect.poll(() => saved.length, { timeout: 10_000 }).toBe(2)
      expect(saved[1]!.permanent.keyId).toEqual(credentials.permanent.keyId)
      expect(saved[1]!.temporary!.keyId).not.toEqual(credentials.temporary.keyId)
      await expect(client.getMe()).resolves.toEqual({ userId: 7n })
      // Initial owner + temporary + SDK cached + rejected cache + ONE replacement.
      expect(fixture.stats.connections).toBe(interruptRecoveryBootstrap ? 6 : 5)
    } finally {
      await client.close()
    }
  }, 30_000)

  it("recovers a live invalidation without replaying an ambiguous mutation", async () => {
    const fixture = await testServer({ invalidateAfterMutation: true })
    const { permanent, connection } = await authenticatedTestConnection(fixture)
    const transport = new InlineProtocolV3Transport({
      url: fixture.url,
      rsaPublicKeys: fixture.publicKeys,
      credentials: { permanent: permanent.authorization, temporary: connection.authorization },
    })
    await connection.close()
    await permanent.close()
    const protocol = new ProtocolClient({ transport, getConnectionInit: () => ({ token: "", layer: 1 }) })
    try {
      await protocol.startTransport()
      await expect.poll(() => protocol.state).toBe("open")
      await expect(protocol.callRpc(Method.DELETE_CHAT))
        .rejects.toMatchObject({ code: "commit-outcome-unknown" })
      await expect.poll(() => fixture.stats.connections, { timeout: 10_000 }).toBe(4)
      await expect.poll(() => protocol.state).toBe("open")
      expect(fixture.stats.mutations).toBe(1)
      await expect(protocol.callRpc(Method.GET_ME))
        .resolves.toMatchObject({ oneofKind: "getMe" })
    } finally {
      await protocol.stopTransport()
    }
  }, 30_000)

  it.each(["session_revoked_confirmed", "replacement-failed"])(
    "stops recovery for %s without repeated connections", async (failure) => {
      const fixture = await testServer()
      const { permanent, connection } = await authenticatedTestConnection(fixture)
      const transport = new InlineProtocolV3Transport({
        url: fixture.url,
        rsaPublicKeys: fixture.publicKeys,
        credentials: { permanent: permanent.authorization, temporary: connection.authorization },
      })
      await connection.close()
      await permanent.close()
      const iterator = transport.events[Symbol.asyncIterator]()
      try {
        await transport.start()
        await iterator.next()
        await iterator.next()
        if (failure === "replacement-failed") fixture.forgetPermanentAuthority()
        fixture.closeActive(failure === "replacement-failed" ? "authorization_unavailable" : failure)
        const event = await iterator.next()
        expect(event.value).toMatchObject(failure === "replacement-failed"
          ? { type: "connecting" }
          : { type: "message", message: { body: { oneofKind: "connectionError" } } })
        await expect.poll(() => transport.getDiagnostics().state, { timeout: 10_000 }).toBe("idle")
        const connections = fixture.stats.connections
        await new Promise((resolve) => setTimeout(resolve, 1_100))
        expect(fixture.stats.connections).toBe(connections)
        expect(connections).toBe(failure === "replacement-failed" ? 4 : 3)
      } finally {
        await transport.stop()
      }
    }, 30_000,
  )

  it("uses V3 as the high-level SDK session owner", async () => {
    const fixture = await testServer()
    const permanent = await InlineProtocolV3Connection.connect({
      url: fixture.url,
      rsaPublicKeys: fixture.publicKeys,
    })
    const challenge = await permanent.authBegin({
      identifier: { oneofKind: "email", email: "v3@example.com" },
    })
    await permanent.authComplete({ challengeId: challenge.challengeId, code: "123456" })

    let storedTemporary = false
    const client = new InlineSdkClient({
      baseUrl: "http://127.0.0.1",
      inlineProtocol: {
        credentials: { permanent: permanent.authorization },
        rsaPublicKeys: fixture.publicKeys,
        realtimeUrl: fixture.url,
        onCredentials: (credentials) => { storedTemporary = credentials.temporary !== undefined },
      },
    })
    await client.connect()
    await expect(client.getMe()).resolves.toEqual({ userId: 7n })
    expect(storedTemporary).toBe(true)

    await client.close()
    await permanent.close()
  }, 30_000)
})
