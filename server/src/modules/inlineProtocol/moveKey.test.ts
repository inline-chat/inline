import { describe, expect, setDefaultTimeout, test } from "bun:test"
import { eq } from "drizzle-orm"
import { randomBytes } from "node:crypto"
import { AuthUpgradeDeclined_Reason, type AuthMoveKeyResult } from "@inline-chat/protocol/core"
import { authKeyId } from "@inline-chat/protocol/secure"
import { handshakeV2KeyMoveProof } from "@inline-chat/protocol/server"
import { db, schema } from "@in/server/db"
import { setupTestLifecycle, testUtils } from "@in/server/__tests__/setup"
import { PermanentAuthorizationKeyRepository } from "@in/server/db/models/inlineProtocol"
import { InlineProtocolUploadRepository } from "@in/server/db/models/inlineProtocolUploads"
import { InlineError } from "@in/server/types/errors"
import type { InlineProtocolApplicationContext } from "./application"
import { InlineProtocolAuthorizationKeys } from "./authorizationKeys"
import { makeAuthorizationKeyCipher } from "./keyCipher"
import { moveInlineProtocolKey } from "./moveKey"
import { TemporaryAuthorizationKeyStore } from "./temporaryKeys"

setDefaultTimeout(20_000)

const cipher = makeAuthorizationKeyCipher({
  activeId: "move-test", keys: new Map([["move-test", new Uint8Array(32).fill(7)]]),
})
const repository = new PermanentAuthorizationKeyRepository(cipher)

const makeKey = async (suite: number) => {
  const key = Uint8Array.from(randomBytes(256))
  const keyId = authKeyId(key)
  expect(await repository.create({ key, keyId, temporary: false, serverSalt: 1n, suite })).toBe("created")
  const context: InlineProtocolApplicationContext = {
    authorization: { authKeyId: keyId, permanent: true, temporaryBound: false, suite },
  }
  return { key, keyId, context }
}

/** A device as it is today: a permanent key bound to a logged-in session. */
const makeDevice = async (email: string, suite = 0) => {
  const user = await testUtils.createUser(email)
  const { session } = await testUtils.createSessionForUser(user.id, { clientType: "ios" })
  const source = await makeKey(suite)
  expect(await repository.authorize(source.keyId, user.id, session.id)).toBe(true)
  return { user, session, source }
}

const moved: { source: string; destination: string }[] = []
const dependencies = (distrustedSuites = 0) => ({
  cipher,
  distrustedSuites,
  onMoved: (source: Uint8Array, destination: Uint8Array) => {
    moved.push({ source: Buffer.from(source).toString("hex"), destination: Buffer.from(destination).toString("hex") })
  },
})
const move = (
  source: { key: Uint8Array; keyId: Uint8Array },
  destination: { key: Uint8Array; context: InlineProtocolApplicationContext },
  options: { proof?: Uint8Array; distrustedSuites?: number } = {},
) => moveInlineProtocolKey({
  sourceAuthKeyId: source.keyId,
  proof: options.proof ?? handshakeV2KeyMoveProof(source.key, destination.key),
}, destination.context, dependencies(options.distrustedSuites))

const row = async (id: Uint8Array) => (await db.select().from(schema.inlineProtocolAuthKeys)
  .where(eq(schema.inlineProtocolAuthKeys.authKeyId, Buffer.from(id))))[0]!
const sessionRow = async (id: number) => (await db.select().from(schema.sessions).where(eq(schema.sessions.id, id)))[0]!
const reason = (result: AuthMoveKeyResult) =>
  result.state.oneofKind === "declined" ? result.state.declined.reason : result.state.oneofKind
const expectUnchanged = async (source: { keyId: Uint8Array }, destination: { keyId: Uint8Array }) => {
  const [from, to] = [await row(source.keyId), await row(destination.keyId)]
  expect(from.movedToAuthKeyId).toBeNull()
  expect(to.userId).toBeNull()
  expect(to.accountSessionId).toBeNull()
}

describe("permanent key move", () => {
  setupTestLifecycle()

  test("moves the session to the new key and keeps the device logged in", async () => {
    moved.length = 0
    const { user, session, source } = await makeDevice("move-ok@example.test")
    const destination = await makeKey(1)
    const uploads = new InlineProtocolUploadRepository()
    const upload = await uploads.create({
      userId: user.id,
      accountSessionId: session.id,
      permanentAuthKeyId: source.keyId,
      temporaryAuthKeyId: new Uint8Array(8).fill(0x21),
    }, {
      fileName: "in-flight.txt", mimeType: "text/plain", byteCount: 4n,
      sha256: new Uint8Array(32).fill(0x42), kind: "document",
    })

    const result = await move(source, destination)
    expect(result.state.oneofKind).toBe("authorized")
    if (result.state.oneofKind !== "authorized") return
    expect(result.state.authorized.accountSessionId).toBe(BigInt(session.id))
    expect(result.state.authorized.user?.id).toBe(BigInt(user.id))

    const [from, to] = [await row(source.keyId), await row(destination.keyId)]
    expect(to.userId).toBe(user.id)
    expect(to.accountSessionId).toBe(session.id)
    expect(to.authorizedAt).not.toBeNull()
    expect(to.revokedAt).toBeNull()
    expect(from.revokedAt).not.toBeNull()
    expect(Buffer.from(from.movedToAuthKeyId!)).toEqual(Buffer.from(destination.keyId))
    // The move retires a credential. It is not a logout.
    expect((await sessionRow(session.id)).revoked).toBeNull()
    expect(moved).toEqual([{
      source: Buffer.from(source.keyId).toString("hex"),
      destination: Buffer.from(destination.keyId).toString("hex"),
    }])

    // The old key no longer authorizes anything and the new one carries the session.
    expect(await repository.getActive(source.keyId)).toBeUndefined()
    const active = await repository.getActive(destination.keyId)
    expect(active).toMatchObject({ userId: user.id, accountSessionId: session.id, suite: 1 })
    // A holder of the moved key is told to re-read its credentials, never "session revoked".
    expect(await repository.loadRevokedForBinding(source.keyId)).toBeUndefined()

    // The upload started under the old key finishes under the new one.
    expect(await uploads.finish(upload.uploadId, {
      userId: user.id, accountSessionId: session.id, permanentAuthKeyId: destination.keyId,
    })).toEqual({ kind: "pending" })
    expect((await uploads.claim(upload.uploadId, upload.capability)).kind).toBe("claimed")
  })

  test("a retry after a lost reply returns the same answer and changes nothing", async () => {
    const { session, source } = await makeDevice("move-retry@example.test")
    const destination = await makeKey(1)
    expect((await move(source, destination)).state.oneofKind).toBe("authorized")
    const before = [await row(source.keyId), await row(destination.keyId)]
    moved.length = 0

    // The retry arrives on the destination, which is now bound.
    const retry = await moveInlineProtocolKey({
      sourceAuthKeyId: source.keyId,
      proof: handshakeV2KeyMoveProof(source.key, destination.key),
    }, {
      authorization: {
        authKeyId: destination.keyId, permanent: true, temporaryBound: false, suite: 1,
        userId: before[1]!.userId!, accountSessionId: session.id,
      },
    }, dependencies())
    expect(retry.state.oneofKind).toBe("authorized")
    if (retry.state.oneofKind === "authorized") {
      expect(retry.state.authorized.accountSessionId).toBe(BigInt(session.id))
    }
    expect([await row(source.keyId), await row(destination.keyId)]).toEqual(before)
    expect(moved).toEqual([])
  })

  test("a moved key cannot be moved again to another key", async () => {
    const { source } = await makeDevice("move-once@example.test")
    const [first, second] = [await makeKey(1), await makeKey(1)]
    expect((await move(source, first)).state.oneofKind).toBe("authorized")
    expect(reason(await move(source, second))).toBe(AuthUpgradeDeclined_Reason.SOURCE_REJECTED)
    expect((await row(second.keyId)).userId).toBeNull()
  })

  test("two moves from one key at the same time: exactly one wins", async () => {
    const { session, source } = await makeDevice("move-race@example.test")
    const [first, second] = [await makeKey(1), await makeKey(1)]
    const results = await Promise.all([move(source, first), move(source, second)])
    expect(results.map((result) => result.state.oneofKind).sort()).toEqual(["authorized", "declined"])
    const bound = [await row(first.keyId), await row(second.keyId)].filter((key) => key.accountSessionId === session.id)
    expect(bound).toHaveLength(1)
    expect((await row(source.keyId)).movedToAuthKeyId!.toString("hex")).toBe(bound[0]!.authKeyId.toString("hex"))
  })

  test("refuses a wrong proof and a proof made for another destination", async () => {
    const { source } = await makeDevice("move-proof@example.test")
    const [destination, other] = [await makeKey(1), await makeKey(1)]
    const flipped = handshakeV2KeyMoveProof(source.key, destination.key)
    flipped[0]! ^= 1
    expect(reason(await move(source, destination, { proof: flipped }))).toBe(AuthUpgradeDeclined_Reason.SOURCE_REJECTED)
    expect(reason(await move(source, destination, {
      proof: handshakeV2KeyMoveProof(source.key, other.key),
    }))).toBe(AuthUpgradeDeclined_Reason.SOURCE_REJECTED)
    // Holding the destination alone is not enough.
    expect(reason(await move(source, destination, {
      proof: handshakeV2KeyMoveProof(destination.key, destination.key),
    }))).toBe(AuthUpgradeDeclined_Reason.SOURCE_REJECTED)
    await expectUnchanged(source, destination)
  })

  test("never moves a session down to a weaker suite", async () => {
    const v1 = await makeDevice("move-to-v1@example.test")
    const v1Destination = await makeKey(0)
    expect(reason(await move(v1.source, v1Destination))).toBe(AuthUpgradeDeclined_Reason.INELIGIBLE)
    await expectUnchanged(v1.source, v1Destination)

    const higher = await makeDevice("move-down@example.test", 2)
    const lower = await makeKey(1)
    expect(reason(await move(higher.source, lower))).toBe(AuthUpgradeDeclined_Reason.INELIGIBLE)
    await expectUnchanged(higher.source, lower)
  })

  test("moves between keys of the same suite, for re-keying after a pin is dropped", async () => {
    const { session, source } = await makeDevice("move-same-suite@example.test", 1)
    const destination = await makeKey(1)
    expect((await move(source, destination)).state.oneofKind).toBe("authorized")
    expect((await row(destination.keyId)).accountSessionId).toBe(session.id)
  })

  test("refuses a destination that already carries a session", async () => {
    const { source } = await makeDevice("move-bound-a@example.test")
    const other = await makeDevice("move-bound-b@example.test", 1)
    expect(reason(await move(source, other.source))).toBe(AuthUpgradeDeclined_Reason.INELIGIBLE)
    expect((await row(source.keyId)).movedToAuthKeyId).toBeNull()
    expect((await row(other.source.keyId)).userId).toBe(other.user.id)
  })

  test("refuses a source that carries no live session", async () => {
    const destination = await makeKey(1)

    const neverLoggedIn = await makeKey(0)
    expect(reason(await move(neverLoggedIn, destination))).toBe(AuthUpgradeDeclined_Reason.SOURCE_REJECTED)

    const unknownKey = Uint8Array.from(randomBytes(256))
    expect(reason(await move({ key: unknownKey, keyId: authKeyId(unknownKey) }, destination)))
      .toBe(AuthUpgradeDeclined_Reason.SOURCE_REJECTED)

    const loggedOut = await makeDevice("move-logged-out@example.test")
    await repository.revoke(loggedOut.source.keyId)
    expect(reason(await move(loggedOut.source, destination))).toBe(AuthUpgradeDeclined_Reason.SOURCE_REJECTED)

    const sessionGone = await makeDevice("move-session-gone@example.test")
    await db.update(schema.sessions).set({ revoked: new Date() }).where(eq(schema.sessions.id, sessionGone.session.id))
    expect(reason(await move(sessionGone.source, destination))).toBe(AuthUpgradeDeclined_Reason.SOURCE_REJECTED)

    const deleted = await makeDevice("move-deleted@example.test")
    await db.update(schema.users).set({ deleted: true }).where(eq(schema.users.id, deleted.user.id))
    expect(reason(await move(deleted.source, destination))).toBe(AuthUpgradeDeclined_Reason.SOURCE_REJECTED)

    expect(reason(await move(destination, destination))).toBe(AuthUpgradeDeclined_Reason.SOURCE_REJECTED)
    expect((await row(destination.keyId)).userId).toBeNull()
  })

  test("refuses to move a key out of a distrusted suite", async () => {
    const { source } = await makeDevice("move-distrusted@example.test")
    const destination = await makeKey(1)
    expect(reason(await move(source, destination, { distrustedSuites: 0b1 })))
      .toBe(AuthUpgradeDeclined_Reason.SOURCE_REJECTED)
    await expectUnchanged(source, destination)
  })

  test("only a permanent key's own connection may ask, with well-formed input", async () => {
    const { source } = await makeDevice("move-shape@example.test")
    const destination = await makeKey(1)
    const proof = handshakeV2KeyMoveProof(source.key, destination.key)
    const rejects = async (run: Promise<unknown>, type: string) => {
      const error = await run.then(() => undefined, (caught: unknown) => caught)
      expect(error).toBeInstanceOf(InlineError)
      expect(String((error as InlineError).type)).toBe(type)
    }
    await rejects(moveInlineProtocolKey({ sourceAuthKeyId: source.keyId, proof }, {
      authorization: { authKeyId: destination.keyId, permanent: false, temporaryBound: true, suite: 1 },
    }, dependencies()), "UNAUTHORIZED")
    await rejects(moveInlineProtocolKey({ sourceAuthKeyId: source.keyId.slice(0, 7), proof }, destination.context, dependencies()), "BAD_REQUEST")
    await rejects(moveInlineProtocolKey({ sourceAuthKeyId: source.keyId, proof: proof.slice(0, 32) }, destination.context, dependencies()), "BAD_REQUEST")
    // A destination the server does not hold is not an identity at all.
    const stranger = Uint8Array.from(randomBytes(256))
    await rejects(moveInlineProtocolKey({ sourceAuthKeyId: source.keyId, proof }, {
      authorization: { authKeyId: authKeyId(stranger), permanent: true, temporaryBound: false, suite: 1 },
    }, dependencies()), "UNAUTHORIZED")
    await expectUnchanged(source, destination)
  })

  test("after a move, temporary keys bound to the old key stop working in this process", async () => {
    const { user, session, source } = await makeDevice("move-temporary@example.test")
    const now = Math.floor(Date.now() / 1_000)
    const temporary = new TemporaryAuthorizationKeyStore(() => now)
    const authorizationKeys = new InlineProtocolAuthorizationKeys(repository, temporary)
    const temporaryKey = Uint8Array.from(randomBytes(256))
    const temporaryKeyId = authKeyId(temporaryKey)
    await authorizationKeys.create({
      key: temporaryKey, keyId: temporaryKeyId, temporary: true, serverSalt: 2n, expiresAt: now + 3_600,
    })
    await authorizationKeys.bindTemporary({
      temporaryAuthKeyId: temporaryKeyId, permanentAuthKeyId: source.keyId, temporarySessionId: 1n, nonce: 2n,
      expiresAt: now + 3_600, userId: user.id, accountSessionId: session.id,
    })
    expect((await authorizationKeys.load(temporaryKeyId))?.binding?.accountSessionId).toBe(session.id)

    const destination = await makeKey(1)
    const result = await moveInlineProtocolKey({
      sourceAuthKeyId: source.keyId,
      proof: handshakeV2KeyMoveProof(source.key, destination.key),
    }, destination.context, {
      cipher,
      onMoved: (from, to) => {
        authorizationKeys.retireMovedPermanent(from)
        authorizationKeys.invalidatePermanent(to)
      },
    })
    expect(result.state.oneofKind).toBe("authorized")
    expect(await authorizationKeys.load(temporaryKeyId)).toBeUndefined()
    // The new permanent key loads with the session and its suite.
    expect(await authorizationKeys.load(destination.keyId)).toMatchObject({
      temporary: false, suite: 1, authorized: { userId: user.id, accountSessionId: session.id },
    })
  })
})
