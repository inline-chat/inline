import {
  HANDSHAKE_SUITE_1,
  handshakeV2ServerKeyId,
  kemKeyPairFromSeed,
  type HandshakeV2ServerStaticKey,
} from "@inline-chat/protocol/server"
import { bytesToHex, equalBytes } from "@inline-chat/protocol/secure"
import { installNodeKemBackend } from "@inline-chat/protocol/secure/node"
import { and, count, eq, inArray, isNull, ne, sql } from "drizzle-orm"
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto"
import { db } from "@in/server/db"
import { inlineProtocolServerKeys } from "@in/server/db/schema/inlineProtocol"
import { InlineProtocolConfigurationError, InlineProtocolKeyStoreError } from "./errors"
import type { InlineProtocolSecretKeyRing } from "./keyCipher"
import { HANDSHAKE_V2_ACCEPTED_SUITES } from "./suites"

// packages/protocol/docs/handshake-v2.md, section 4.

const IV_BYTES = 12
const TAG_BYTES = 16
const SEED_BYTES = 32
const WRAPPED_BYTES = IV_BYTES + TAG_BYTES + SEED_BYTES
const KEY_ID_BYTES = 8
const ASSOCIATED_DATA_LABEL = Buffer.from("inline-protocol-server-key")
/** Unretired keys kept per suite: the pinned pair, or one pinned and the next one waiting. */
const MINIMUM_UNRETIRED_KEYS = 2
/** Bounds generation if a caller passes pins that can never be satisfied. */
const MAXIMUM_GENERATED_PER_START = 4
const GENERATION_LOCK = "inline-protocol:server-keys"

export interface ServerKeySeedCipher {
  readonly activeKeyId: string
  wrap(keyId: Uint8Array, seed: Uint8Array): Buffer
  unwrap(keyId: Uint8Array, keyEncryptionKeyId: string, wrapped: Uint8Array): Buffer
}

/** Same ring as wrapped authorization keys; the label keeps the two kinds of row apart. */
export const makeServerKeySeedCipher = (ring: InlineProtocolSecretKeyRing): ServerKeySeedCipher => {
  const keyFor = (id: string): Buffer => {
    const value = ring.keys.get(id)
    if (!value) throw new InlineProtocolKeyStoreError({ operation: "server_key_unknown_kek" })
    return Buffer.from(value)
  }
  const associatedData = (keyId: Uint8Array, keyEncryptionKeyId: string): Buffer => {
    if (keyId.length !== KEY_ID_BYTES) throw new InlineProtocolKeyStoreError({ operation: "server_key_id_length" })
    return Buffer.concat([ASSOCIATED_DATA_LABEL, Buffer.from(keyId), Buffer.from(keyEncryptionKeyId)])
  }
  return {
    activeKeyId: ring.activeId,
    wrap: (keyId, seed) => {
      if (seed.length !== SEED_BYTES) throw new InlineProtocolKeyStoreError({ operation: "server_key_wrap_length" })
      try {
        const iv = randomBytes(IV_BYTES)
        const cipher = createCipheriv("aes-256-gcm", keyFor(ring.activeId), iv)
        cipher.setAAD(associatedData(keyId, ring.activeId))
        const ciphertext = Buffer.concat([cipher.update(seed), cipher.final()])
        return Buffer.concat([iv, cipher.getAuthTag(), ciphertext])
      } catch (cause) {
        if (cause instanceof InlineProtocolKeyStoreError) throw cause
        throw new InlineProtocolKeyStoreError({ operation: "server_key_wrap", cause })
      }
    },
    unwrap: (keyId, keyEncryptionKeyId, wrapped) => {
      if (wrapped.length !== WRAPPED_BYTES) throw new InlineProtocolKeyStoreError({ operation: "server_key_unwrap_length" })
      try {
        const bytes = Buffer.from(wrapped)
        const decipher = createDecipheriv("aes-256-gcm", keyFor(keyEncryptionKeyId), bytes.subarray(0, IV_BYTES))
        decipher.setAAD(associatedData(keyId, keyEncryptionKeyId))
        decipher.setAuthTag(bytes.subarray(IV_BYTES, IV_BYTES + TAG_BYTES))
        return Buffer.concat([decipher.update(bytes.subarray(IV_BYTES + TAG_BYTES)), decipher.final()])
      } catch (cause) {
        if (cause instanceof InlineProtocolKeyStoreError) throw cause
        throw new InlineProtocolKeyStoreError({ operation: "server_key_unwrap", cause })
      }
    },
  }
}

/** What clients pin and the verification document lists. */
export type PublishedHandshakeV2ServerKey = {
  suite: number
  /** 16 lowercase hex characters. */
  id: string
  /** base64url without padding. */
  publicKey: string
}

export type InlineProtocolHandshakeV2Keys = {
  staticKeys: readonly HandshakeV2ServerStaticKey[]
  acceptedSuites: number
  published: readonly PublishedHandshakeV2ServerKey[]
}

export type HandshakeV2TrustRoots = {
  handshakeV2ServerKeys?: readonly PublishedHandshakeV2ServerKey[]
  retiredServerKeyIds?: readonly string[]
}

const decodeKeyId = (id: string): Buffer => {
  if (!/^[0-9a-f]{16}$/.test(id)) {
    throw new InlineProtocolConfigurationError({ reason: "A handshake v2 server key ID must be 16 lowercase hex characters" })
  }
  return Buffer.from(id, "hex")
}

const makeKey = async (suite: number, seed: Uint8Array) => {
  const key = await kemKeyPairFromSeed(seed)
  return { key, keyId: handshakeV2ServerKeyId(suite, key.encapsulationKey) }
}

/**
 * Loads the server's handshake v2 static keys, creating and retiring rows as the bundled trust
 * roots require. Every server process reads the same rows; generation holds an advisory lock so
 * two processes starting together agree on one set.
 */
export const loadInlineProtocolHandshakeV2Keys = async (input: {
  keyEncryptionRing: InlineProtocolSecretKeyRing
  trustRoots: HandshakeV2TrustRoots
  /** Production: every bundled pin must be present and unretired, or the listener does not start. */
  requirePinnedKeys: boolean
}): Promise<InlineProtocolHandshakeV2Keys> => {
  // The static key answers unlimited chosen ciphertexts, so decapsulation must be the runtime's
  // constant-time implementation and never the portable JavaScript one.
  if (!await installNodeKemBackend()) {
    throw new InlineProtocolConfigurationError({ reason: "This runtime has no native ML-KEM-1024 for handshake v2" })
  }
  const cipher = makeServerKeySeedCipher(input.keyEncryptionRing)
  const suite = HANDSHAKE_SUITE_1
  const pins = (input.trustRoots.handshakeV2ServerKeys ?? []).filter((pin) => pin.suite === suite)
  const pinnedIds = new Set(pins.map((pin) => decodeKeyId(pin.id).toString("hex")))
  const retiredIds = (input.trustRoots.retiredServerKeyIds ?? []).map(decodeKeyId)
  if (retiredIds.some((id) => pinnedIds.has(id.toString("hex")))) {
    throw new InlineProtocolConfigurationError({ reason: "A handshake v2 server key is both pinned and retired" })
  }

  let rows: (typeof inlineProtocolServerKeys.$inferSelect)[]
  try {
    rows = await db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${GENERATION_LOCK}, 0))`)
      if (retiredIds.length > 0) {
        await tx.update(inlineProtocolServerKeys).set({ retiredAt: new Date() }).where(and(
          inArray(inlineProtocolServerKeys.keyId, retiredIds),
          isNull(inlineProtocolServerKeys.retiredAt),
        ))
      }
      const unretired = await tx.select().from(inlineProtocolServerKeys).where(and(
        eq(inlineProtocolServerKeys.suite, suite),
        isNull(inlineProtocolServerKeys.retiredAt),
      )).orderBy(inlineProtocolServerKeys.createdAt, inlineProtocolServerKeys.keyId)
      const hasNext = () => unretired.some((row) => !pinnedIds.has(row.keyId.toString("hex")))
      for (let made = 0; unretired.length < MINIMUM_UNRETIRED_KEYS || !hasNext(); made += 1) {
        if (made >= MAXIMUM_GENERATED_PER_START) {
          throw new InlineProtocolKeyStoreError({ operation: "server_key_generation_bound" })
        }
        const seed = randomBytes(SEED_BYTES)
        try {
          const { key, keyId } = await makeKey(suite, seed)
          const publicKey = Buffer.from(key.encapsulationKey)
          key.erase()
          const [inserted] = await tx.insert(inlineProtocolServerKeys).values({
            keyId: Buffer.from(keyId),
            suite,
            publicKey,
            seedEncrypted: cipher.wrap(keyId, seed),
            keyEncryptionKeyId: cipher.activeKeyId,
          }).returning()
          if (!inserted) throw new InlineProtocolKeyStoreError({ operation: "server_key_insert" })
          unretired.push(inserted)
        } finally {
          seed.fill(0)
        }
      }
      return unretired
    })
  } catch (cause) {
    if (cause instanceof InlineProtocolKeyStoreError || cause instanceof InlineProtocolConfigurationError) throw cause
    throw new InlineProtocolKeyStoreError({ operation: "server_key_load", cause })
  }

  const staticKeys: HandshakeV2ServerStaticKey[] = []
  for (const row of rows) {
    const seed = cipher.unwrap(row.keyId, row.keyEncryptionKeyId, row.seedEncrypted)
    try {
      // A corrupted or swapped row must not make the server publish one key and decapsulate
      // with another, so the stored public half is checked against the seed, not trusted.
      const { key, keyId } = await makeKey(row.suite, seed)
      if (!equalBytes(keyId, row.keyId) || !equalBytes(key.encapsulationKey, row.publicKey)) {
        key.erase()
        throw new InlineProtocolKeyStoreError({ operation: "server_key_verify" })
      }
      staticKeys.push({ suite: row.suite, keyId, key })
    } finally {
      seed.fill(0)
    }
  }

  if (input.requirePinnedKeys) {
    for (const pin of pins) {
      const held = staticKeys.find((key) => bytesToHex(key.keyId) === pin.id)
      if (!held || Buffer.from(held.key.encapsulationKey).toString("base64url") !== pin.publicKey) {
        throw new InlineProtocolConfigurationError({
          reason: "A pinned handshake v2 server key is missing from the database",
        })
      }
    }
  }

  return {
    staticKeys,
    acceptedSuites: HANDSHAKE_V2_ACCEPTED_SUITES,
    published: staticKeys.map((key) => ({
      suite: key.suite,
      id: bytesToHex(key.keyId),
      publicKey: Buffer.from(key.key.encapsulationKey).toString("base64url"),
    })),
  }
}

/** Moves seeds wrapped under an older key-encryption key to the active one. */
export const rewrapInlineProtocolServerKeys = async (
  ring: InlineProtocolSecretKeyRing,
): Promise<{ rewrapped: number; remaining: number }> => {
  const cipher = makeServerKeySeedCipher(ring)
  try {
    const rewrapped = await db.transaction(async (tx) => {
      const rows = await tx.select().from(inlineProtocolServerKeys)
        .where(ne(inlineProtocolServerKeys.keyEncryptionKeyId, cipher.activeKeyId))
        .for("update")
      let changed = 0
      for (const row of rows) {
        const seed = cipher.unwrap(row.keyId, row.keyEncryptionKeyId, row.seedEncrypted)
        try {
          const updated = await tx.update(inlineProtocolServerKeys).set({
            seedEncrypted: cipher.wrap(row.keyId, seed),
            keyEncryptionKeyId: cipher.activeKeyId,
          }).where(eq(inlineProtocolServerKeys.keyId, row.keyId))
            .returning({ keyId: inlineProtocolServerKeys.keyId })
          changed += updated.length
        } finally {
          seed.fill(0)
        }
      }
      return changed
    })
    const [{ value: remaining = 0 } = { value: 0 }] = await db.select({ value: count() })
      .from(inlineProtocolServerKeys)
      .where(ne(inlineProtocolServerKeys.keyEncryptionKeyId, cipher.activeKeyId))
    return { rewrapped, remaining }
  } catch (cause) {
    if (cause instanceof InlineProtocolKeyStoreError) throw cause
    throw new InlineProtocolKeyStoreError({ operation: "server_key_rewrap", cause })
  }
}

/** Retired rows count too: their seeds stay readable for as long as the rows exist. */
export const countInlineProtocolServerKeysUsingKeyEncryptionKey = async (
  keyEncryptionKeyId: string,
): Promise<number> => {
  try {
    const [{ value = 0 } = { value: 0 }] = await db.select({ value: count() })
      .from(inlineProtocolServerKeys)
      .where(eq(inlineProtocolServerKeys.keyEncryptionKeyId, keyEncryptionKeyId))
    return value
  } catch (cause) {
    throw new InlineProtocolKeyStoreError({ operation: "server_key_count_kek_usage", cause })
  }
}
