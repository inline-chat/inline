import { describe, expect, test } from "bun:test"
import { constants, generateKeyPairSync, privateDecrypt, randomBytes } from "node:crypto"
import { gunzipSync } from "node:zlib"
import {
  HandshakeV2ErrorCode,
  InlineHandshakeClient,
  InlineHandshakeV2Client,
  InlineProtocolServerSession,
  MessageIdGenerator,
  ServiceConstructor,
  bytesToHex,
  createTemporaryKeyBindingProof,
  decodeHandshakeError,
  decodeInlineApplicationObject,
  decodeRpcResult,
  decodeUnencryptedRecord,
  decryptRecord,
  encodeBindTempAuthKey,
  encodeInlineInvoke,
  encodeReqPqMulti,
  encodeUnencryptedRecord,
  encryptRecord,
  handshakeV2ServerKeyId,
  kemKeyPairFromSeed,
  makeRsaPublicKey,
  serviceConstructor,
  type EstablishedAuthorizationKey,
  type HandshakeV2ServerEvent,
  type HandshakeV2ServerStaticKey,
  type LoadedServerAuthorizationKey,
  type ServerApplicationAuthorization,
  type ServerAuthorizationKeyRepository,
  type ServerReplayRepository,
} from "../src/secure/index.js"

const nowMilliseconds = 1_796_500_000_000
const paddingFor = (bodyLength: number) => 12 + ((16 - ((32 + bodyLength + 12) % 16)) % 16)
const systemRandom = (length: number): Uint8Array => Uint8Array.from(randomBytes(length))

class MemoryKeys implements ServerAuthorizationKeyRepository {
  readonly values = new Map<string, LoadedServerAuthorizationKey>()
  failCreate = false

  async create(key: EstablishedAuthorizationKey): Promise<"created" | "collision"> {
    if (this.failCreate) throw new Error("store is down")
    const id = bytesToHex(key.keyId)
    if (this.values.has(id)) return "collision"
    this.values.set(id, {
      key: key.key.slice(),
      keyId: key.keyId.slice(),
      temporary: key.temporary,
      expiresAt: key.expiresAt,
      suite: key.suite ?? 0,
      currentServerSalt: key.serverSalt,
    })
    return "created"
  }

  async load(authKeyId: Uint8Array) { return this.values.get(bytesToHex(authKeyId)) }

  async bindTemporary(input: Parameters<ServerAuthorizationKeyRepository["bindTemporary"]>[0]): Promise<"created"> {
    const key = this.values.get(bytesToHex(input.temporaryAuthKeyId))!
    key.binding = {
      permanentAuthKeyId: input.permanentAuthKeyId.slice(),
      temporarySessionId: input.temporarySessionId,
      nonce: input.nonce,
      expiresAt: input.expiresAt,
      userId: input.userId,
      accountSessionId: input.accountSessionId,
    }
    return "created"
  }

  async rotateServerSalt(): Promise<boolean> { return false }
  async revoke(authKeyId: Uint8Array): Promise<boolean> { return this.values.delete(bytesToHex(authKeyId)) }
}

const replay: ServerReplayRepository = {
  claim: async () => ({ kind: "claimed" }),
  complete: async () => ({ kind: "completed" }),
  dropAnswer: async () => "unknown",
  forgetAnswer: async () => {},
}

const rsa = (() => {
  const pair = generateKeyPairSync("rsa", { modulusLength: 2048, publicExponent: 65537 })
  const jwk = pair.publicKey.export({ format: "jwk" })
  const profile = makeRsaPublicKey(
    Uint8Array.from(Buffer.from(jwk.n!, "base64url")),
    Uint8Array.from(Buffer.from(jwk.e!, "base64url")),
  )
  return {
    profile,
    server: {
      ...profile,
      rawDecrypt: (ciphertext: Uint8Array) => Uint8Array.from(privateDecrypt({
        key: pair.privateKey, padding: constants.RSA_NO_PADDING,
      }, ciphertext)),
    },
  }
})()

const staticKey: HandshakeV2ServerStaticKey = await (async () => {
  const key = await kemKeyPairFromSeed(systemRandom(32))
  return { suite: 1, keyId: handshakeV2ServerKeyId(1, key.encapsulationKey), key }
})()
const pin = { suite: 1, keyId: staticKey.keyId, publicKey: staticKey.key.encapsulationKey }

const makeHarness = (options: { v2?: boolean } = {}) => {
  const keys = new MemoryKeys()
  const events: HandshakeV2ServerEvent[] = []
  const authorizations: ServerApplicationAuthorization[] = []
  const makeSession = () => new InlineProtocolServerSession({
    rsaKeys: [rsa.server],
    ...(options.v2 === false ? {} : {
      handshakeV2: { staticKeys: [staticKey], acceptedSuites: 0b10, onEvent: (event) => events.push(event) },
    }),
    authorizationKeys: keys,
    replay,
    application: {
      dispatch: async ({ payload, authorization }) => {
        authorizations.push(authorization)
        return { kind: "result", payload: Uint8Array.of(9, ...payload) }
      },
    },
    randomBytes: systemRandom,
    nowMilliseconds: () => nowMilliseconds,
    gunzip: (packed, maximum) => gunzipSync(packed, { maxOutputLength: maximum }),
  })
  const ids = new MessageIdGenerator()
  let sequence = 0
  const record = (body: Uint8Array) => {
    sequence += 1
    return encodeUnencryptedRecord(ids.next(nowMilliseconds, sequence, 0), body)
  }
  const handshakeV2 = async (temporary: boolean, session = makeSession()) => {
    const client = new InlineHandshakeV2Client({ serverKey: pin, randomBytes: systemRandom })
    const [serverHello] = await session.receive(record(await client.begin(temporary)))
    const result = await client.receive(decodeUnencryptedRecord(serverHello!).body)
    expect(await session.receive(record(result.request))).toEqual([])
    return { session, established: result.established }
  }
  const handshakeV1 = async (temporary: boolean, session = makeSession()) => {
    const client = new InlineHandshakeClient({ rsaKeys: [rsa.profile], randomBytes: systemRandom })
    let request = client.begin(temporary)
    for (let step = 0; step < 3; step += 1) {
      const [response] = await session.receive(record(request))
      const result = client.receive(decodeUnencryptedRecord(response!).body)
      if ("request" in result) request = result.request
      else return { session, established: result.established }
    }
    throw new Error("v1 handshake did not establish")
  }
  return { keys, events, authorizations, makeSession, ids, record, handshakeV2, handshakeV1 }
}

const encrypted = (key: EstablishedAuthorizationKey, sessionId: bigint, messageId: bigint, sequenceNumber: number, body: Uint8Array) =>
  encryptRecord(key.key, "client-to-server", {
    serverSalt: key.serverSalt, sessionId, messageId, sequenceNumber, body,
  }, randomBytes(paddingFor(body.length)))

describe("handshake v2 in a server session", () => {
  test("a v2 key carries encrypted records exactly as a v1 key does", async () => {
    const harness = makeHarness()
    const { session, established } = await harness.handshakeV2(false)
    expect(session.hasEstablishedAuthorization).toBeTrue()
    expect(harness.keys.values.get(bytesToHex(established.keyId))!.suite).toBe(1)
    expect(harness.events.map((event) => event.kind)).toEqual(["client_hello", "client_finished"])
    harness.keys.values.get(bytesToHex(established.keyId))!.authorized = { userId: 7, accountSessionId: 70 }

    const sessionId = 4242n
    const messageId = harness.ids.next(nowMilliseconds, 50, 0)
    const outputs = await session.receive(
      encrypted(established, sessionId, messageId, 1, encodeInlineInvoke(Uint8Array.of(1, 2, 3))),
    )
    const bodies = outputs.map((output) => decryptRecord(output, established.key, {
      direction: "server-to-client",
      sessionId,
      validServerSalts: new Set([established.serverSalt]),
      nowSeconds: nowMilliseconds / 1000,
    }).body)
    const result = decodeRpcResult(bodies.find((body) => serviceConstructor(body) === ServiceConstructor.rpcResult)!)
    expect(result.requestMessageId).toBe(messageId)
    expect(decodeInlineApplicationObject(result.result)).toEqual({ kind: "result", payload: Uint8Array.of(9, 1, 2, 3) })
    expect(harness.authorizations[0]).toMatchObject({ permanent: true, suite: 1, userId: 7 })
  })

  test("a fresh connection finds a v2 key by its ID", async () => {
    const harness = makeHarness()
    const { established } = await harness.handshakeV2(false)
    harness.keys.values.get(bytesToHex(established.keyId))!.authorized = { userId: 7, accountSessionId: 70 }
    const outputs = await harness.makeSession().receive(encrypted(
      established, 99n, harness.ids.next(nowMilliseconds, 60, 0), 1, encodeInlineInvoke(Uint8Array.of(5)),
    ))
    expect(outputs.length).toBeGreaterThan(0)
    expect(harness.authorizations[0]!.suite).toBe(1)
  })

  test("a rejected ClientHello is answered with a HandshakeError record and the session ends", async () => {
    const harness = makeHarness()
    const session = harness.makeSession()
    const client = new InlineHandshakeV2Client({ serverKey: pin, randomBytes: systemRandom })
    const clientHello = await client.begin(false)
    clientHello[60]! ^= 0xff
    const outputs = await session.receive(harness.record(clientHello))
    expect(outputs).toHaveLength(1)
    expect(decodeHandshakeError(decodeUnencryptedRecord(outputs[0]!).body).code).toBe(
      HandshakeV2ErrorCode.unknownServerKey,
    )
    expect(session.destroyed).toBeTrue()
    expect(session.hasEstablishedAuthorization).toBeFalse()
    await expect(session.receive(harness.record(await client.begin(false).catch(() => clientHello)))).rejects.toThrow()
  })

  test("a store failure after ClientFinished is answered with error 5 and the session ends", async () => {
    const harness = makeHarness()
    const session = harness.makeSession()
    const client = new InlineHandshakeV2Client({ serverKey: pin, randomBytes: systemRandom })
    const [serverHello] = await session.receive(harness.record(await client.begin(true)))
    const result = await client.receive(decodeUnencryptedRecord(serverHello!).body)
    harness.keys.failCreate = true
    const outputs = await session.receive(harness.record(result.request))
    expect(decodeHandshakeError(decodeUnencryptedRecord(outputs[0]!).body).code).toBe(HandshakeV2ErrorCode.unavailable)
    expect(session.destroyed).toBeTrue()
    expect(session.hasEstablishedAuthorization).toBeFalse()
    expect(harness.keys.values.size).toBe(0)
  })

  test("a connection never mixes the two handshakes", async () => {
    const harness = makeHarness()
    // v2 first, then a v1 message.
    {
      const session = harness.makeSession()
      const client = new InlineHandshakeV2Client({ serverKey: pin, randomBytes: systemRandom })
      await session.receive(harness.record(await client.begin(false)))
      await expect(session.receive(harness.record(encodeReqPqMulti(systemRandom(16))))).rejects.toThrow()
    }
    // v1 first, then a ClientHello.
    {
      const session = harness.makeSession()
      await session.receive(harness.record(encodeReqPqMulti(systemRandom(16))))
      const client = new InlineHandshakeV2Client({ serverKey: pin, randomBytes: systemRandom })
      await expect(session.receive(harness.record(await client.begin(false)))).rejects.toThrow()
    }
    expect(harness.keys.values.size).toBe(0)
  })

  test("v1 still works next to v2, and a server without v2 keys refuses a ClientHello", async () => {
    const harness = makeHarness()
    const v1 = await harness.handshakeV1(false)
    expect(harness.keys.values.get(bytesToHex(v1.established.keyId))!.suite).toBe(0)

    const withoutV2 = makeHarness({ v2: false })
    const client = new InlineHandshakeV2Client({ serverKey: pin, randomBytes: systemRandom })
    await expect(withoutV2.makeSession().receive(withoutV2.record(await client.begin(false)))).rejects.toThrow()
  })

  test("a temporary key binds only to a permanent key of the same or a lower suite", async () => {
    const bind = async (permanentVersion: 1 | 2, temporaryVersion: 1 | 2) => {
      const harness = makeHarness()
      const permanent = (await (permanentVersion === 2 ? harness.handshakeV2(false) : harness.handshakeV1(false))).established
      harness.keys.values.get(bytesToHex(permanent.keyId))!.authorized = { userId: 42, accountSessionId: 84 }
      const { session, established: temporary } =
        await (temporaryVersion === 2 ? harness.handshakeV2(true) : harness.handshakeV1(true))
      const sessionId = 24680n
      const messageId = harness.ids.next(nowMilliseconds, 90, 0)
      const nonce = 13579n
      const body = encodeBindTempAuthKey({
        permanentAuthKeyId: new DataView(permanent.keyId.buffer, permanent.keyId.byteOffset, 8).getBigInt64(0, true),
        nonce,
        expiresAt: temporary.expiresAt!,
        encryptedMessage: createTemporaryKeyBindingProof({
          permanentAuthKey: permanent.key,
          temporaryAuthKey: temporary.key,
          temporarySessionId: sessionId,
          messageId,
          nonce,
          expiresAt: temporary.expiresAt!,
          randomInt128: randomBytes(16),
          randomPadding: randomBytes(8),
        }),
      })
      await session.receive(encrypted(temporary, sessionId, messageId, 1, body))
      return harness.keys.values.get(bytesToHex(temporary.keyId))!.binding
    }
    expect(await bind(2, 2)).toMatchObject({ userId: 42 })
    // A v2 build protects its traffic with v2 temporary keys before its permanent key has moved.
    expect(await bind(1, 2)).toMatchObject({ userId: 42 })
    expect(await bind(1, 1)).toMatchObject({ userId: 42 })
    await expect(bind(2, 1)).rejects.toThrow("Temporary key suite is below the permanent key's suite")
  })
})
