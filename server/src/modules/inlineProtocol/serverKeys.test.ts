import { describe, expect, setDefaultTimeout, test } from "bun:test"
import { eq } from "drizzle-orm"
import { constants, generateKeyPairSync, privateDecrypt, randomBytes } from "node:crypto"
import { gunzipSync } from "node:zlib"
import {
  InlineHandshakeV2Client,
  InlineProtocolServerSession,
  MessageIdGenerator,
  decodeUnencryptedRecord,
  encodeUnencryptedRecord,
  handshakeV2ServerKeyId,
  kemEncapsulate,
  makeRsaPublicKey,
} from "@inline-chat/protocol/secure"
import { db, schema } from "@in/server/db"
import { setupTestLifecycle } from "@in/server/__tests__/setup"
import { PermanentAuthorizationKeyRepository } from "@in/server/db/models/inlineProtocol"
import { InlineProtocolAuthorizationKeys } from "./authorizationKeys"
import { InlineProtocolConfigurationError, InlineProtocolKeyStoreError } from "./errors"
import { makeAuthorizationKeyCipher, type InlineProtocolSecretKeyRing } from "./keyCipher"
import {
  countInlineProtocolServerKeysUsingKeyEncryptionKey,
  loadInlineProtocolHandshakeV2Keys,
  makeServerKeySeedCipher,
  rewrapInlineProtocolServerKeys,
  type HandshakeV2TrustRoots,
} from "./serverKeys"
import { TemporaryAuthorizationKeyStore } from "./temporaryKeys"

setDefaultTimeout(30_000)

const oldRing: InlineProtocolSecretKeyRing = { activeId: "old", keys: new Map([["old", new Uint8Array(32).fill(0x11)]]) }
const newRing: InlineProtocolSecretKeyRing = {
  activeId: "new",
  keys: new Map([["old", new Uint8Array(32).fill(0x11)], ["new", new Uint8Array(32).fill(0x22)]]),
}
const load = (trustRoots: HandshakeV2TrustRoots = {}, options: {
  ring?: InlineProtocolSecretKeyRing
  requirePinnedKeys?: boolean
} = {}) => loadInlineProtocolHandshakeV2Keys({
  keyEncryptionRing: options.ring ?? oldRing,
  trustRoots,
  requirePinnedKeys: options.requirePinnedKeys ?? false,
})
const rows = () => db.select().from(schema.inlineProtocolServerKeys).orderBy(schema.inlineProtocolServerKeys.createdAt)
const ids = (keys: { published: readonly { id: string }[] }) => keys.published.map((key) => key.id).sort()
const failure = (run: Promise<unknown>) => run.then(() => undefined, (error: unknown) => error)

describe("handshake v2 server keys", () => {
  setupTestLifecycle()

  test("a seed is bound to its key ID and key-encryption key, and is not an authorization key", () => {
    const cipher = makeServerKeySeedCipher(newRing)
    const [keyId, otherId] = [new Uint8Array(8).fill(1), new Uint8Array(8).fill(2)]
    const seed = Uint8Array.from(randomBytes(32))
    const wrapped = cipher.wrap(keyId, seed)
    expect(wrapped).toHaveLength(60)
    expect(Uint8Array.from(cipher.unwrap(keyId, "new", wrapped))).toEqual(seed)
    expect(() => cipher.unwrap(otherId, "new", wrapped)).toThrow(InlineProtocolKeyStoreError)
    expect(() => cipher.unwrap(keyId, "old", wrapped)).toThrow(InlineProtocolKeyStoreError)
    expect(() => cipher.unwrap(keyId, "absent", wrapped)).toThrow(InlineProtocolKeyStoreError)
    expect(() => cipher.wrap(keyId, seed.slice(0, 31))).toThrow(InlineProtocolKeyStoreError)
    // Same ring, same key ID: a wrapped authorization key and a wrapped seed never open as each other.
    const authorizationKeys = makeAuthorizationKeyCipher(newRing)
    expect(() => authorizationKeys.unwrap(keyId, "new", wrapped)).toThrow(InlineProtocolKeyStoreError)
    expect(() => cipher.unwrap(keyId, "new", authorizationKeys.wrap(keyId, new Uint8Array(256)))).toThrow(InlineProtocolKeyStoreError)
  })

  test("the first start makes two keys and later starts read the same two", async () => {
    const first = await load()
    expect(first.staticKeys).toHaveLength(2)
    expect(first.acceptedSuites).toBe(0b10)
    for (const [index, key] of first.staticKeys.entries()) {
      expect(key.suite).toBe(1)
      expect(key.key.encapsulationKey).toHaveLength(1665)
      expect(key.keyId).toEqual(handshakeV2ServerKeyId(1, key.key.encapsulationKey))
      expect(first.published[index]).toEqual({
        suite: 1,
        id: Buffer.from(key.keyId).toString("hex"),
        publicKey: Buffer.from(key.key.encapsulationKey).toString("base64url"),
      })
    }
    const stored = await rows()
    expect(stored).toHaveLength(2)
    expect(stored.every((row) => row.seedEncrypted.length === 60 && row.retiredAt === null)).toBeTrue()

    const second = await load()
    expect(ids(second)).toEqual(ids(first))
    expect(await rows()).toHaveLength(2)
  })

  test("two servers starting together agree on one set of keys", async () => {
    const [left, right] = await Promise.all([load(), load()])
    expect(ids(left)).toEqual(ids(right))
    expect(await rows()).toHaveLength(2)
  })

  test("once both keys are pinned, a next key is made for the following release", async () => {
    const first = await load()
    const pinned = await load({ handshakeV2ServerKeys: first.published }, { requirePinnedKeys: true })
    expect(pinned.staticKeys).toHaveLength(3)
    expect(ids(pinned)).toEqual(expect.arrayContaining(ids(first)))
    // The unpinned key is the next one; nothing more is made until it is pinned too.
    expect(ids(await load({ handshakeV2ServerKeys: first.published }))).toEqual(ids(pinned))
  })

  test("a key named as retired stops being accepted and published", async () => {
    const first = await load()
    const [dropped, kept] = first.published
    const after = await load({ retiredServerKeyIds: [dropped!.id] })
    expect(ids(after)).not.toContain(dropped!.id)
    expect(ids(after)).toContain(kept!.id)
    expect(after.staticKeys).toHaveLength(2)
    const stored = await rows()
    expect(stored).toHaveLength(3)
    expect(stored.find((row) => row.keyId.toString("hex") === dropped!.id)!.retiredAt).not.toBeNull()
    // Retirement is one-way: a later start without the instruction does not bring the key back.
    expect(ids(await load())).toEqual(ids(after))
  })

  test("refuses to start when a pinned key is missing, retired, or contradicted", async () => {
    const first = await load()
    const stranger = { suite: 1, id: "00112233aabbccdd", publicKey: first.published[0]!.publicKey }
    expect(await failure(load({ handshakeV2ServerKeys: [stranger] }, { requirePinnedKeys: true })))
      .toBeInstanceOf(InlineProtocolConfigurationError)
    const wrongPublicKey = { ...first.published[0]!, publicKey: first.published[1]!.publicKey }
    expect(await failure(load({ handshakeV2ServerKeys: [wrongPublicKey] }, { requirePinnedKeys: true })))
      .toBeInstanceOf(InlineProtocolConfigurationError)
    expect(await failure(load({
      handshakeV2ServerKeys: first.published, retiredServerKeyIds: [first.published[0]!.id],
    }))).toBeInstanceOf(InlineProtocolConfigurationError)
    expect(await failure(load({ retiredServerKeyIds: ["NOT-HEX"] }))).toBeInstanceOf(InlineProtocolConfigurationError)
    // Outside production a missing pin is not fatal: local servers hold their own keys.
    expect((await load({ handshakeV2ServerKeys: [stranger] })).staticKeys.length).toBeGreaterThanOrEqual(2)
  })

  test("refuses to start on a row whose public key does not come from its seed", async () => {
    const first = await load()
    const [one, two] = await rows()
    // A swapped public key would make the server publish one key and decapsulate with another.
    await db.update(schema.inlineProtocolServerKeys).set({ publicKey: two!.publicKey })
      .where(eq(schema.inlineProtocolServerKeys.keyId, one!.keyId))
    expect(await failure(load())).toBeInstanceOf(InlineProtocolKeyStoreError)
    await db.update(schema.inlineProtocolServerKeys).set({ publicKey: one!.publicKey })
      .where(eq(schema.inlineProtocolServerKeys.keyId, one!.keyId))
    expect(ids(await load())).toEqual(ids(first))
    // A seed moved onto another row fails its own authentication.
    await db.update(schema.inlineProtocolServerKeys).set({ seedEncrypted: two!.seedEncrypted })
      .where(eq(schema.inlineProtocolServerKeys.keyId, one!.keyId))
    expect(await failure(load())).toBeInstanceOf(InlineProtocolKeyStoreError)
    // A ring without the key-encryption key cannot read the seeds.
    expect(await failure(load({}, {
      ring: { activeId: "other", keys: new Map([["other", new Uint8Array(32).fill(9)]]) },
    }))).toBeInstanceOf(InlineProtocolKeyStoreError)
  })

  test("rewrapping moves every seed to the active key-encryption key", async () => {
    const first = await load()
    await load({ retiredServerKeyIds: [first.published[0]!.id] })
    expect(await countInlineProtocolServerKeysUsingKeyEncryptionKey("old")).toBe(3)
    // Retired rows are rewrapped too, so the old key-encryption key is free to go.
    expect(await rewrapInlineProtocolServerKeys(newRing)).toEqual({ rewrapped: 3, remaining: 0 })
    expect(await countInlineProtocolServerKeysUsingKeyEncryptionKey("old")).toBe(0)
    expect(await countInlineProtocolServerKeysUsingKeyEncryptionKey("new")).toBe(3)
    expect(await rewrapInlineProtocolServerKeys(newRing)).toEqual({ rewrapped: 0, remaining: 0 })
    const onlyNew: InlineProtocolSecretKeyRing = { activeId: "new", keys: new Map([["new", newRing.keys.get("new")!]]) }
    const after = await load({}, { ring: onlyNew })
    expect(ids(after)).toContain(first.published[1]!.id)
  })

  test("a client that pins a published key gets a suite 1 key the server stores as suite 1", async () => {
    const keys = await load()
    const published = keys.published[1]!
    const pin = {
      suite: published.suite,
      keyId: Uint8Array.from(Buffer.from(published.id, "hex")),
      publicKey: Uint8Array.from(Buffer.from(published.publicKey, "base64url")),
    }
    const now = Date.now()
    const repository = new PermanentAuthorizationKeyRepository(makeAuthorizationKeyCipher(oldRing))
    const temporary = new TemporaryAuthorizationKeyStore(() => Math.floor(now / 1_000))
    const authorizationKeys = new InlineProtocolAuthorizationKeys(repository, temporary)
    const pair = generateKeyPairSync("rsa", { modulusLength: 2048, publicExponent: 65537 })
    const jwk = pair.publicKey.export({ format: "jwk" })
    const system = (length: number) => Uint8Array.from(randomBytes(length))
    const messageIds = new MessageIdGenerator()
    let sequence = 0
    const handshake = async (temporaryKey: boolean) => {
      const session = new InlineProtocolServerSession({
        rsaKeys: [{
          ...makeRsaPublicKey(
            Uint8Array.from(Buffer.from(jwk.n!, "base64url")),
            Uint8Array.from(Buffer.from(jwk.e!, "base64url")),
          ),
          rawDecrypt: (ciphertext) => Uint8Array.from(privateDecrypt({
            key: pair.privateKey, padding: constants.RSA_NO_PADDING,
          }, ciphertext)),
        }],
        handshakeV2: { staticKeys: keys.staticKeys, acceptedSuites: keys.acceptedSuites },
        authorizationKeys,
        replay: {
          claim: async () => ({ kind: "claimed" }),
          complete: async () => ({ kind: "completed" }),
          dropAnswer: async () => "unknown",
          forgetAnswer: async () => {},
        },
        application: { dispatch: async () => ({ kind: "result", payload: new Uint8Array() }) },
        randomBytes: system,
        nowMilliseconds: () => now,
        gunzip: (packed, maximum) => Uint8Array.from(gunzipSync(packed, { maxOutputLength: maximum })),
      })
      const record = (body: Uint8Array) => {
        sequence += 1
        return encodeUnencryptedRecord(messageIds.next(now, sequence, 0), body)
      }
      const client = new InlineHandshakeV2Client({ serverKey: pin, randomBytes: system })
      const [serverHello] = await session.receive(record(await client.begin(temporaryKey)))
      const result = await client.receive(decodeUnencryptedRecord(serverHello!).body)
      expect(await session.receive(record(result.request))).toEqual([])
      return result.established
    }

    const permanent = await handshake(false)
    expect(permanent.suite).toBe(1)
    const [stored] = await db.select().from(schema.inlineProtocolAuthKeys)
      .where(eq(schema.inlineProtocolAuthKeys.authKeyId, Buffer.from(permanent.keyId)))
    expect(stored).toMatchObject({ suite: 1, userId: null, movedToAuthKeyId: null })
    const loaded = await authorizationKeys.load(permanent.keyId)
    expect(loaded).toMatchObject({ temporary: false, suite: 1 })
    expect(Buffer.from(loaded!.key)).toEqual(Buffer.from(permanent.key))

    const shortLived = await handshake(true)
    expect(await authorizationKeys.load(shortLived.keyId)).toMatchObject({ temporary: true, suite: 1 })
    temporary.clear()
  })

  // A coarse check, not a side-channel measurement: it would catch an implementation that
  // returns early on a wrong ML-KEM ciphertext, and nothing subtler.
  test("decapsulating an altered ciphertext takes about as long as a valid one", async () => {
    const [key] = (await load()).staticKeys
    const valid = (await kemEncapsulate(key!.key.encapsulationKey, (length) => Uint8Array.from(randomBytes(length)))).ciphertext
    const altered = valid.slice()
    altered[100]! ^= 0x40
    expect(await key!.key.decapsulate(altered)).not.toEqual(await key!.key.decapsulate(valid))
    const rounds = 300
    const samples: { valid: number[]; altered: number[] } = { valid: [], altered: [] }
    for (let round = 0; round < rounds; round += 1) {
      // Interleaved, so drift in machine load lands on both sets alike.
      for (const kind of round % 2 === 0 ? ["valid", "altered"] as const : ["altered", "valid"] as const) {
        const started = performance.now()
        await key!.key.decapsulate(kind === "valid" ? valid : altered)
        samples[kind].push(performance.now() - started)
      }
    }
    const median = (values: number[]) => values.sort((a, b) => a - b)[Math.floor(values.length / 2)]!
    const ratio = median(samples.altered) / median(samples.valid)
    expect(ratio).toBeGreaterThan(0.6)
    expect(ratio).toBeLessThan(1.6)
  })
})
