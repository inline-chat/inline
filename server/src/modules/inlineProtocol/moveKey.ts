import {
  AuthUpgradeDeclined_Reason,
  type AuthMoveKeyRequest,
  type AuthMoveKeyResult,
} from "@inline-chat/protocol/core"
import { authKeyId as deriveAuthKeyId, equalBytes } from "@inline-chat/protocol/secure"
import { handshakeV2KeyMoveProof } from "@inline-chat/protocol/server"
import { and, eq } from "drizzle-orm"
import { timingSafeEqual } from "node:crypto"
import { db } from "@in/server/db"
import {
  inlineProtocolAuthKeys,
  inlineProtocolUploads,
  inlineUploads,
  sessions,
  users,
  type DbInlineProtocolAuthKey,
} from "@in/server/db/schema"
import type { Transaction } from "@in/server/db/types"
import { lockGridMutations } from "@in/server/modules/grid/roomLifecycle"
import { encodeUser } from "@in/server/realtime/encoders/encodeUser"
import { InlineError } from "@in/server/types/errors"
import { Log, LogLevel } from "@in/server/utils/log"
import type { InlineProtocolApplicationContext } from "./application"
import type { AuthorizationKeyCipher } from "./keyCipher"
import { HANDSHAKE_DISTRUSTED_SUITES } from "./suites"

// packages/protocol/docs/handshake-v2.md, section 10.

const KEY_ID_BYTES = 8
const PROOF_BYTES = 48
/** The destination must come from handshake v2: a move never lands on an RSA and Diffie-Hellman key. */
const MINIMUM_DESTINATION_SUITE = 1

// Successful moves must survive the production default of WARN, as session upgrades do.
const log = new Log("InlineProtocol.V3.KeyMove", LogLevel.INFO)

type MoveOutcome = "moved" | "recovered" | "ineligible" | "source_rejected" | "invalid_request" |
  "key_rejected" | "internal_error" | "cancelled"
type MoveObservation = {
  phase: "validation" | "preflight" | "transaction"
  moved?: "moved" | "recovered"
  suites?: { source: number; destination: number }
  authority?: { userId: number; sessionId: number }
}

const record = (outcome: MoveOutcome, observation: MoveObservation, started: number): void => {
  const metadata = {
    outcome,
    phase: observation.phase,
    duration_ms: Math.max(0, Math.round(performance.now() - started)),
    ...(observation.suites ? { source_suite: observation.suites.source, destination_suite: observation.suites.destination } : {}),
    // Account identifiers only after a commit, never from a declined or failed request.
    ...(outcome === "moved" || outcome === "recovered" ? observation.authority : {}),
  }
  try {
    if (outcome === "internal_error") log.error("key_move", metadata)
    else if (outcome === "source_rejected" || outcome === "invalid_request" || outcome === "key_rejected") {
      log.warn("key_move", metadata)
    } else log.info("key_move", metadata)
  } catch {
    // Telemetry must never turn a committed move into an apparent failure.
  }
}

const declined = (reason: AuthUpgradeDeclined_Reason): AuthMoveKeyResult => ({
  state: { oneofKind: "declined", declined: { reason } },
})

export type InlineProtocolKeyMoveDependencies = {
  cipher: AuthorizationKeyCipher
  /** Runs after a move commits, to drop the source's temporary keys and cached authority here. */
  onMoved: (sourceAuthKeyId: Uint8Array, destinationAuthKeyId: Uint8Array) => void
  /** Bit n set: keys of suite n cannot be moved. */
  distrustedSuites?: number
}

/**
 * Replaces a device's permanent key without a new login. The account session, push
 * registration, device identity and permissions are untouched; only the credential changes.
 * The connection's own permanent key is the destination, so a caller cannot name another.
 */
export async function moveInlineProtocolKey(
  request: AuthMoveKeyRequest,
  context: InlineProtocolApplicationContext,
  dependencies: InlineProtocolKeyMoveDependencies,
): Promise<AuthMoveKeyResult> {
  const started = performance.now()
  const observation: MoveObservation = { phase: "validation" }
  try {
    const result = await performMove(request, context, dependencies, observation)
    const outcome: MoveOutcome = result.state.oneofKind === "authorized" ? observation.moved! :
      result.state.oneofKind === "declined" && result.state.declined.reason === AuthUpgradeDeclined_Reason.INELIGIBLE
        ? "ineligible"
        : "source_rejected"
    // Recorded only once the transaction, including COMMIT, has finished.
    record(outcome, observation, started)
    return result
  } catch (error) {
    const cancelled = context.signal?.aborted === true || (error instanceof DOMException && error.name === "AbortError")
    const outcome: MoveOutcome = cancelled ? "cancelled" : error instanceof InlineError && error.code < 500 ?
      error.type === "BAD_REQUEST" ? "invalid_request" : "key_rejected" : "internal_error"
    record(outcome, observation, started)
    if (cancelled || error instanceof InlineError) throw error
    // Database and key-store errors may carry SQL parameters or key material; the generic
    // dispatcher logs what it is given, so it gets only a fixed error.
    throw new InlineError(InlineError.ApiError.INTERNAL)
  }
}

const expired = (key: DbInlineProtocolAuthKey, now: Date): boolean =>
  key.expiresAt !== null && key.expiresAt <= now

const keyRow = async (
  database: Pick<Transaction, "select">,
  id: Buffer,
  lock: boolean,
): Promise<DbInlineProtocolAuthKey | undefined> => {
  const query = database.select().from(inlineProtocolAuthKeys).where(eq(inlineProtocolAuthKeys.authKeyId, id))
  return (await (lock ? query.for("update") : query).limit(1))[0]
}

async function performMove(
  request: AuthMoveKeyRequest,
  context: InlineProtocolApplicationContext,
  dependencies: InlineProtocolKeyMoveDependencies,
  observation: MoveObservation,
): Promise<AuthMoveKeyResult> {
  if (!context.authorization.permanent || context.authorization.authKeyId.length !== KEY_ID_BYTES) {
    throw new InlineError(InlineError.ApiError.UNAUTHORIZED)
  }
  if (request.sourceAuthKeyId.length !== KEY_ID_BYTES || request.proof.length !== PROOF_BYTES) {
    throw new InlineError(InlineError.ApiError.BAD_REQUEST)
  }
  const destinationId = Buffer.from(context.authorization.authKeyId)
  const sourceId = Buffer.from(request.sourceAuthKeyId)
  if (sourceId.equals(destinationId)) return declined(AuthUpgradeDeclined_Reason.SOURCE_REJECTED)
  const distrustedSuites = dependencies.distrustedSuites ?? HANDSHAKE_DISTRUSTED_SUITES

  observation.phase = "preflight"
  // Everything a stranger could get wrong is refused here, before the shared mutation lock: an
  // unbound key is cheap to make and must not be able to queue work behind that lock.
  const candidate = await keyRow(db, destinationId, false)
  const now = new Date()
  if (!candidate || candidate.revokedAt || expired(candidate, now)) {
    throw new InlineError(InlineError.ApiError.UNAUTHORIZED)
  }
  if (candidate.suite < MINIMUM_DESTINATION_SUITE) return declined(AuthUpgradeDeclined_Reason.INELIGIBLE)
  const origin = await keyRow(db, sourceId, false)
  if (!origin) return declined(AuthUpgradeDeclined_Reason.SOURCE_REJECTED)
  observation.suites = { source: origin.suite, destination: candidate.suite }

  // A key ID is a hash of the key, checked on unwrap, so these bytes cannot change under the
  // locks taken below and the proof needs verifying only once. It is verified whether the
  // source is active or already moved, so a retry and a stranger are told apart by the proof.
  const sourceKey = dependencies.cipher.unwrap(sourceId, origin.keyEncryptionKeyId, origin.authKeyEncrypted)
  const destinationKey = dependencies.cipher.unwrap(destinationId, candidate.keyEncryptionKeyId, candidate.authKeyEncrypted)
  let proven: boolean
  try {
    if (!equalBytes(deriveAuthKeyId(sourceKey), sourceId) || !equalBytes(deriveAuthKeyId(destinationKey), destinationId)) {
      throw new InlineError(InlineError.ApiError.INTERNAL)
    }
    proven = timingSafeEqual(handshakeV2KeyMoveProof(sourceKey, destinationKey), request.proof)
  } finally {
    sourceKey.fill(0)
    destinationKey.fill(0)
  }
  if (!proven || origin.userId === null) return declined(AuthUpgradeDeclined_Reason.SOURCE_REJECTED)
  const userId = origin.userId

  observation.phase = "transaction"
  const result = await db.transaction(async (tx): Promise<AuthMoveKeyResult & { committedMove?: boolean }> => {
    // The lock order of session upgrade, replacement and revocation: the mutation lock, the
    // user, the keys, then the session. Two moves that share a key take the key rows in the
    // same order (ascending ID) and so cannot deadlock. Every condition is checked again here.
    await lockGridMutations(tx)
    const [user] = await tx.select().from(users).where(eq(users.id, userId)).for("share").limit(1)
    const sourceFirst = Buffer.compare(sourceId, destinationId) < 0
    const first = await keyRow(tx, sourceFirst ? sourceId : destinationId, true)
    const second = await keyRow(tx, sourceFirst ? destinationId : sourceId, true)
    const source = sourceFirst ? first : second
    const destination = sourceFirst ? second : first
    const lockedAt = new Date()
    if (!destination || destination.revokedAt || expired(destination, lockedAt)) {
      throw new InlineError(InlineError.ApiError.UNAUTHORIZED)
    }
    if (!source) return declined(AuthUpgradeDeclined_Reason.SOURCE_REJECTED)

    if (source.movedToAuthKeyId !== null) {
      // The retry after a lost reply: the source row is the durable receipt of the move.
      if (!source.movedToAuthKeyId.equals(destinationId)) return declined(AuthUpgradeDeclined_Reason.SOURCE_REJECTED)
      const [session] = destination.userId === null || destination.accountSessionId === null ? [] :
        await tx.select().from(sessions).where(and(
          eq(sessions.id, destination.accountSessionId),
          eq(sessions.userId, destination.userId),
        )).for("update").limit(1)
      if (!user || user.deleted === true || user.id !== destination.userId || !session || session.revoked) {
        throw new InlineError(InlineError.ApiError.UNAUTHORIZED)
      }
      observation.moved = "recovered"
      observation.authority = { userId: user.id, sessionId: session.id }
      return { state: { oneofKind: "authorized", authorized: {
        user: encodeUser({ user, viewerUserId: user.id }),
        accountSessionId: BigInt(session.id),
      } } }
    }

    const sourceUsable = !source.revokedAt && !expired(source, lockedAt) &&
      source.userId !== null && source.accountSessionId !== null && source.authorizedAt !== null &&
      (distrustedSuites & (1 << source.suite)) === 0
    if (!sourceUsable || !user || user.deleted === true || user.id !== source.userId) {
      return declined(AuthUpgradeDeclined_Reason.SOURCE_REJECTED)
    }
    const [session] = await tx.select().from(sessions).where(and(
      eq(sessions.id, source.accountSessionId!),
      eq(sessions.userId, user.id),
    )).for("update").limit(1)
    if (!session || session.revoked) return declined(AuthUpgradeDeclined_Reason.SOURCE_REJECTED)
    if (destination.userId !== null || destination.accountSessionId !== null ||
        destination.suite < MINIMUM_DESTINATION_SUITE || source.suite > destination.suite) {
      return declined(AuthUpgradeDeclined_Reason.INELIGIBLE)
    }

    await tx.update(inlineProtocolAuthKeys).set({
      userId: user.id,
      accountSessionId: session.id,
      authorizedAt: lockedAt,
      lastUsedAt: lockedAt,
    }).where(eq(inlineProtocolAuthKeys.authKeyId, destinationId))
    // Not the repository's `revoke`: that also revokes the account session, which would log
    // the device out of the session it has just moved.
    await tx.update(inlineProtocolAuthKeys).set({
      revokedAt: lockedAt,
      movedToAuthKeyId: destinationId,
    }).where(eq(inlineProtocolAuthKeys.authKeyId, sourceId))
    // Uploads are owned by the permanent key. Left on the source, in-flight uploads would
    // fail and their retries would hit the (account session, client upload ID) unique index.
    await tx.update(inlineProtocolUploads).set({ permanentAuthKeyId: destinationId })
      .where(eq(inlineProtocolUploads.permanentAuthKeyId, sourceId))
    await tx.update(inlineUploads).set({ permanentAuthKeyId: destinationId })
      .where(eq(inlineUploads.permanentAuthKeyId, sourceId))

    observation.moved = "moved"
    observation.authority = { userId: user.id, sessionId: session.id }
    return {
      committedMove: true,
      state: { oneofKind: "authorized", authorized: {
        user: encodeUser({ user, viewerUserId: user.id }),
        accountSessionId: BigInt(session.id),
      } },
    }
  })

  if (result.committedMove) {
    try {
      dependencies.onMoved(sourceId, destinationId)
    } catch {
      // The move is committed. Stale cached authority for the source ages out by itself.
    }
  }
  return { state: result.state }
}
