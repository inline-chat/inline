import type {
  EstablishedAuthorizationKey,
  LoadedServerAuthorizationKey,
  ServerAuthorizationKeyRepository,
} from "@inline-chat/protocol/server"
import { bytesToHex } from "@inline-chat/protocol/secure"
import type { PermanentAuthorizationKey, PermanentAuthorizationKeyRepository } from "@in/server/db/models/inlineProtocol"
import { Log } from "@in/server/utils/log"
import { HANDSHAKE_DISTRUSTED_SUITES } from "./suites"
import { TemporaryAuthorizationKeyStore } from "./temporaryKeys"

const log = new Log("InlineProtocol.AuthorizationKeys")

/**
 * A bound temporary key never relies on a permanent-authority check older than this.
 * Local revocations invalidate immediately; this bounds cross-process lag only.
 */
export const AUTHORITY_CACHE_TTL_MS = 30_000
/**
 * Past this age a cached authority is still served while one background lookup refreshes it, so a
 * busy socket never waits on Postgres in its record queue. Only an entry past the TTL blocks.
 */
export const AUTHORITY_REFRESH_AFTER_MS = 20_000
const NEGATIVE_AUTHORITY_CACHE_TTL_MS = 5_000
const MAX_AUTHORITY_CACHE_ENTRIES = 10_000

/** Only the identity a binding is checked against; the permanent key bytes are never retained. */
type PermanentAuthority = {
  userId?: number
  accountSessionId?: number
  /** Unix seconds. */
  expiresAt?: number
}

type AuthorityCacheEntry = {
  value: PermanentAuthority | undefined
  verifiedAt: number
  generation: number
  /** Each entry starts at most one background refresh; a failed one is not retried before the TTL. */
  refreshStarted?: boolean
}

export type InlineProtocolAuthorizationKeysOptions = {
  /** Monotonic milliseconds. */
  nowMilliseconds?: () => number
  nowSeconds?: () => number
  /** Bit n set: keys of suite n are refused, as an unknown key is. */
  distrustedSuites?: number
}

type PermanentRepository = Pick<
  PermanentAuthorizationKeyRepository,
  "create" | "getActive" | "loadRevokedForBinding" | "revoke" | "rotateServerSalt"
>

export class InlineProtocolAuthorizationKeys implements ServerAuthorizationKeyRepository {
  readonly #authorities = new Map<string, AuthorityCacheEntry>()
  readonly #nowMilliseconds: () => number
  readonly #nowSeconds: () => number
  readonly #distrustedSuites: number
  /** Bumped by every invalidation, so a lookup that raced one never repopulates the cache. */
  #generation = 0

  constructor(
    private readonly permanent: PermanentRepository,
    private readonly temporary: TemporaryAuthorizationKeyStore,
    options: InlineProtocolAuthorizationKeysOptions = {},
  ) {
    this.#nowMilliseconds = options.nowMilliseconds ?? (() => performance.now())
    this.#nowSeconds = options.nowSeconds ?? (() => Math.floor(Date.now() / 1_000))
    this.#distrustedSuites = options.distrustedSuites ?? HANDSHAKE_DISTRUSTED_SUITES
  }

  create(key: EstablishedAuthorizationKey): Promise<"created" | "collision"> {
    return key.temporary ? this.temporary.create(key) : this.permanent.create(key)
  }

  async load(authKeyId: Uint8Array): Promise<LoadedServerAuthorizationKey | undefined> {
    const temporary = this.temporary.get(authKeyId)
    if (temporary) {
      if (temporary.binding) {
        const permanent = await this.#permanentAuthority(temporary.binding.permanentAuthKeyId)
        if (!permanent || permanent.userId !== temporary.binding.userId ||
            permanent.accountSessionId !== temporary.binding.accountSessionId) {
          temporary.key.fill(0)
          this.temporary.revoke(authKeyId)
          return undefined
        }
      }
      return {
        key: temporary.key,
        keyId: temporary.keyId,
        temporary: true,
        expiresAt: temporary.expiresAt,
        currentServerSalt: temporary.serverSalt,
        suite: temporary.suite,
        binding: temporary.binding ? {
          permanentAuthKeyId: temporary.binding.permanentAuthKeyId,
          temporarySessionId: temporary.binding.temporarySessionId,
          nonce: temporary.binding.nonce,
          expiresAt: temporary.binding.expiresAt,
          userId: temporary.binding.userId,
          accountSessionId: temporary.binding.accountSessionId,
        } : undefined,
      }
    }
    const permanent = await this.#activePermanent(authKeyId)
    if (!permanent) return undefined
    return {
      key: permanent.key,
      keyId: permanent.keyId,
      temporary: false,
      currentServerSalt: permanent.currentServerSalt,
      previousServerSalt: permanent.previousServerSalt,
      suite: permanent.suite,
      authorized: permanent.userId !== undefined && permanent.accountSessionId !== undefined
        ? { userId: permanent.userId, accountSessionId: permanent.accountSessionId }
        : undefined,
    }
  }

  loadRevokedForBinding(authKeyId: Uint8Array): Promise<Uint8Array | undefined> {
    return this.permanent.loadRevokedForBinding(authKeyId)
  }

  async bindTemporary(input: {
    temporaryAuthKeyId: Uint8Array
    permanentAuthKeyId: Uint8Array
    temporarySessionId: bigint
    nonce: bigint
    expiresAt: number
    userId: number
    accountSessionId: number
  }): Promise<"created" | "idempotent" | "conflict"> {
    return this.temporary.bind(input.temporaryAuthKeyId, {
      permanentAuthKeyId: input.permanentAuthKeyId,
      temporarySessionId: input.temporarySessionId,
      nonce: input.nonce,
      expiresAt: input.expiresAt,
      userId: input.userId,
      accountSessionId: input.accountSessionId,
    })
  }

  async revokePermanent(authKeyId: Uint8Array): Promise<boolean> {
    this.invalidatePermanent(authKeyId)
    const revoked = await this.permanent.revoke(authKeyId)
    if (revoked) this.temporary.revokePermanent(authKeyId)
    return revoked
  }

  async rotateServerSalt(authKeyId: Uint8Array, newServerSalt: bigint): Promise<boolean> {
    return this.temporary.rotateServerSalt(authKeyId, newServerSalt) ||
      this.permanent.rotateServerSalt(authKeyId, newServerSalt)
  }

  async revoke(authKeyId: Uint8Array): Promise<boolean> {
    if (this.temporary.revoke(authKeyId)) return true
    return this.revokePermanent(authKeyId)
  }

  /**
   * A key move retired this permanent key in favour of another. Unlike a revocation the account
   * session lives on, so only this key's cached authority and its temporary keys go.
   */
  retireMovedPermanent(permanentAuthKeyId: Uint8Array): void {
    this.invalidatePermanent(permanentAuthKeyId)
    this.temporary.revokePermanent(permanentAuthKeyId)
  }

  /** Forces the next bound-key load for this permanent key to re-read Postgres. */
  invalidatePermanent(permanentAuthKeyId: Uint8Array): void {
    this.#generation += 1
    this.#authorities.delete(bytesToHex(permanentAuthKeyId))
  }

  /** Called for local and reconciled session revocations, including logout. */
  invalidateAccountSession(userId: number, accountSessionId: number): void {
    this.#generation += 1
    for (const [id, entry] of this.#authorities) {
      if (entry.value?.userId === userId && entry.value.accountSessionId === accountSessionId) {
        this.#authorities.delete(id)
      }
    }
  }

  get cachedAuthorityCount(): number {
    return this.#authorities.size
  }

  clearTemporary(): void {
    this.temporary.clear()
    this.#authorities.clear()
  }

  async #permanentAuthority(permanentAuthKeyId: Uint8Array): Promise<PermanentAuthority | undefined> {
    const id = bytesToHex(permanentAuthKeyId)
    const now = this.#nowMilliseconds()
    const cached = this.#authorities.get(id)
    if (cached) {
      const ttl = cached.value ? AUTHORITY_CACHE_TTL_MS : NEGATIVE_AUTHORITY_CACHE_TTL_MS
      const expired = cached.value?.expiresAt !== undefined && cached.value.expiresAt <= this.#nowSeconds()
      if (now - cached.verifiedAt < ttl && !expired) {
        // Refresh recency for LRU eviction.
        this.#authorities.delete(id)
        this.#authorities.set(id, cached)
        if (cached.value && !cached.refreshStarted && now - cached.verifiedAt >= AUTHORITY_REFRESH_AFTER_MS) {
          cached.refreshStarted = true
          void this.#refreshAuthority(id, permanentAuthKeyId.slice(), cached)
        }
        return cached.value
      }
      this.#authorities.delete(id)
    }
    const generation = this.#generation
    const loaded = await this.#activePermanent(permanentAuthKeyId)
    const value = loaded ? this.#authorityFrom(loaded) : undefined
    if (generation === this.#generation) {
      this.#authorities.set(id, { value, verifiedAt: this.#nowMilliseconds(), generation })
      while (this.#authorities.size > MAX_AUTHORITY_CACHE_ENTRIES) {
        const oldest = this.#authorities.keys().next().value
        if (oldest === undefined) break
        this.#authorities.delete(oldest)
      }
    }
    return value
  }

  /**
   * Replaces `entry` with a fresh lookup, including a revoked or missing key, which then fails the
   * next check. A failed lookup keeps the entry until its TTL, when the next check blocks and retries.
   */
  async #refreshAuthority(id: string, permanentAuthKeyId: Uint8Array, entry: AuthorityCacheEntry): Promise<void> {
    const generation = this.#generation
    // Age the result from when the lookup started: a revocation after that read is not in it.
    const startedAt = this.#nowMilliseconds()
    try {
      const loaded = await this.#activePermanent(permanentAuthKeyId)
      const value = loaded ? this.#authorityFrom(loaded) : undefined
      // An invalidation, or a blocking lookup that replaced this entry, wins over the refresh.
      if (generation === this.#generation && this.#authorities.get(id) === entry) {
        this.#authorities.delete(id)
        this.#authorities.set(id, { value, verifiedAt: startedAt, generation })
      }
    } catch (error) {
      log.warn("Inline Protocol key authority refresh failed", { error })
    }
  }

  /** A key of a distrusted suite proves nothing, so it is treated as a key the server never had. */
  async #activePermanent(authKeyId: Uint8Array): Promise<PermanentAuthorizationKey | undefined> {
    const loaded = await this.permanent.getActive(authKeyId)
    if (loaded && (this.#distrustedSuites & (1 << loaded.suite)) !== 0) {
      loaded.key.fill(0)
      return undefined
    }
    return loaded
  }

  #authorityFrom(loaded: PermanentAuthorizationKey): PermanentAuthority {
    // Bound-key checks need only identity and expiry. Wipe the unwrapped key at once
    // rather than retaining permanent key material in a long-lived cache.
    loaded.key.fill(0)
    return {
      userId: loaded.userId,
      accountSessionId: loaded.accountSessionId,
      expiresAt: loaded.expiresAt === undefined ? undefined : Math.floor(loaded.expiresAt.getTime() / 1_000),
    }
  }
}
