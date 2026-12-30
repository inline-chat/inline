import {
  GetChatHistoryMode,
  GetChatsInput,
  GetMeInput,
  GetUpdatesResult_ResultType,
  Method,
  SyncSkippedSequence_Reason,
  type GetUpdatesResult,
  type RpcCall,
  type RpcResult,
  type Update,
} from "@inline-chat/protocol/core"
import { Log } from "@inline/log"
import { chatId, messageId, spaceId, type ChatID, type MessageID } from "@inline/ids"
import type { Db } from "../../database"
import { DbObjectKind, messageKey } from "../../database/models"
import { DbQueryPlanType } from "../../database/types"
import { READS } from "../transactions/asked"
import { chatIdForPeer } from "../transactions/dialog-for-peer"
import { getChats } from "../transactions/get-chats"
import { getMe } from "../transactions/get-me"
import { getUserSettings } from "../transactions/get-user-settings"
import {
  upsertChat,
  upsertDialog,
  upsertMessage,
  upsertSpace,
  upsertUser,
} from "../transactions/mappers"
import { provenRanges } from "../../database/history-coverage"
import {
  applyUpdates,
  applyUpdateSidecars,
  hydrateDeletedMessages,
  isOvertaken,
  setPins,
  updatesOfAnswer,
} from "../updates/apply-updates"
import {
  deferredMessageKeysFromUpdates,
  protocolMessageKey,
} from "../updates/deferred-message-updates"
import { isRefused } from "../refused"
import { changeRevision, wasPurgedSince } from "../updates/account-context"
import { markRosterIncomplete, purgeChat, purgeSpace, reconcileSpaceMember } from "../updates/membership"
import { applySpaceSettings } from "../updates/settings"
import { replayProjectedDeferredUpdates } from "../updates/deferred-replay"
import { applyPageAcks } from "../updates/message-ack-update"
import { countUnread } from "../updates/unread-count"
import { DbSyncStorage } from "./db-sync-storage"
import { FetchLimiter } from "./fetch-limiter"
import type { SyncStorage } from "./sync-storage"
import {
  protocolInputPeer,
  protocolUpdateBucket,
  SyncBucketAccessLost,
  syncBucketId,
  type SyncBucketCursor,
  type SyncBucketKey,
  type SyncState,
} from "./sync-types"
import {
  updateBucketKeys,
} from "./update-bucket-key"

export interface SyncRpcClient {
  callRpc(
    method: Method,
    input: RpcCall["input"],
    options?: { timeoutMs?: number },
  ): Promise<RpcResult["result"]>
}

/**
 * A bucket that stopped retrying. It stays stalled, holding its last
 * committed cursor, until the next connection opens or
 * `retryStalledBuckets()` is called. Pushed hints do not restart it.
 *
 * - `retry-limit`: `maxRetryAttempts` consecutive failures (network, invalid
 *   pages, a repair that failed) on this connection.
 * - `repair-unavailable`: the bucket needs an authoritative snapshot this
 *   client or server cannot produce, so retrying cannot help.
 *
 * Discovery (asking which buckets changed) stalls the same way, reported as
 * the user bucket: without its answer the whole account may be behind.
 */
export type SyncBucketStall = {
  bucketId: string
  key: SyncBucketKey
  reason: "retry-limit" | "repair-unavailable"
  attempts: number
  error: unknown
}

export type SyncEngineOptions = {
  db: Db
  client: SyncRpcClient
  storage?: SyncStorage
  logger?: Log
  now?: () => number
  maxConcurrentFetches?: number
  retryDelaysMs?: number[]
  /** Consecutive failed runs of one bucket before it stalls. Default 8. */
  maxRetryAttempts?: number
  /** Called once each time a bucket enters the stalled state. */
  onBucketStalled?: (stall: SyncBucketStall) => void
  /** Wait after bucket work goes idle before a discovery round's confirmation. Default 2 s. */
  discoveryConfirmDelayMs?: number
  /** Wait before asking what changed again after a round of attempts failed. Default 30 s. */
  discoveryRetryDelayMs?: number
  /** `catchingUp` changed. */
  onCatchUpChanged?: () => void
  /**
   * An account that was never read on this device starts from how it is now
   * (`repairUserBucket`), as on the Mac (`fresh_account_bootstrap`). Its
   * history says how it came to that: every chat opened and closed since the
   * account was made, which the lists would go through one page at a time.
   */
  startFromSnapshot?: boolean
  /** The account was read again as it is now, over what was here: no chat's messages are known to be complete. */
  onAccountRepaired?: () => void
}

type BucketWork = {
  key: SyncBucketKey
  targetSeq?: number
  fetchLatest: boolean
  /** Times it was asked for, and how many when the latest fetch began. */
  asked: number
  askedAtFetch: number
  buffered: Map<number, Update>
  task?: Promise<void>
  retryTimer?: ReturnType<typeof setTimeout>
  retryAttempt: number
  stalled?: SyncBucketStall
}

/** Fetching, waiting to, or stalled before it could. */
const isUnfinished = (work: BucketWork) =>
  work.task != null || work.retryTimer != null || work.stalled != null || work.fetchLatest || work.targetSeq != null

const initialLookbackSeconds = 5 * 24 * 60 * 60
const staleStateSeconds = 14 * 24 * 60 * 60
const syncSafetyGapSeconds = 15
/** Discoveries run after a round that found updates, before the date is left held until the next connection. */
const maxDiscoveryConfirmations = 3
const maxTotalUpdates = 1_000
const coldStartTotalLimit = 50
const updatesPageLimit = 200
const repairHistoryLimit = 50
/** Pages a reload takes at most to reach back to what an open chat at its newest shows. */
const REPAIR_PAGES = 4
const rpcTimeoutMs = 15_000

class InvalidSyncEnvelope extends Error {}

/** A repair that failed this time and may succeed on retry. */
class SnapshotRepairRequired extends Error {}
/** A repair this client or server cannot perform; retrying cannot help. */
export class SyncRepairUnavailable extends Error {
  constructor(message: string) {
    super(message)
    this.name = "SyncRepairUnavailable"
  }
}

/** A stretch of a bucket's history. `since`: the changes there were here when it was asked for (`changeRevision`). */
type FetchedPage = { updates: Update[]; sidecars: GetUpdatesResult["sidecars"]; seq: number; date: number; since: number }

const updatesOf = (pages: readonly FetchedPage[]) => pages.flatMap(({ updates }) => updates)

const maxUpdateDate = (updates: Update[]) =>
  updates.reduce(
    (maximum, update) =>
      Math.max(maximum, Number(update.date ?? 0n)),
    0,
  )

/** "Something is new in this chat, space or account": which bucket to read, and how far. */
const isHint = ({ update }: Update) =>
  update.oneofKind === "chatHasNewUpdates" || update.oneofKind === "spaceHasNewUpdates" || update.oneofKind === "userHasNewUpdates"

const hintedChatKey = (
  update: Extract<
    Update["update"],
    { oneofKind: "chatHasNewUpdates" }
  >["chatHasNewUpdates"],
): SyncBucketKey | undefined => {
  if (!update.peerId || update.peerId.type.oneofKind === undefined) {
    return undefined
  }
  return { kind: "chat", peer: update.peerId }
}

/**
 * The chat of a push that has no number of its own. The record of it is in
 * the chat's history, which is read through `seq`. A chat that is not here is
 * read from there only: nothing else says whether the account just got it or
 * just lost it, and the server gives the records, with the dialog, to who has
 * access.
 */
const pushedChat = ({ update }: Update) =>
  update.oneofKind === "newChat" ? update.newChat.chat : update.oneofKind === "chatMoved" ? update.chatMoved.chat : undefined

export class SyncEngine {
  private readonly db: Db
  private readonly client: SyncRpcClient
  private readonly storage: SyncStorage
  private readonly log: Log
  private readonly now: () => number
  private readonly limiter: FetchLimiter
  private readonly retryDelaysMs: number[]
  private readonly discoveryConfirmDelayMs: number
  private readonly discoveryRetryDelayMs: number
  private readonly onCatchUpChanged?: () => void
  private readonly startFromSnapshot: boolean
  private readonly onAccountRepaired?: () => void
  private readonly maxRetryAttempts: number
  private readonly onBucketStalled?: (stall: SyncBucketStall) => void
  private readonly workById = new Map<string, BucketWork>()

  private connected = false
  private stopped = false
  private connectionGeneration = 0
  private globalStateTask: Promise<void> = Promise.resolve()
  private discoveryTask: Promise<void> | null = null
  /**
   * A discovery found updates, and the buckets it found are still syncing.
   * Until the round converges the global date stays put: committing one
   * bucket's date would move it past changes another bucket has not synced
   * yet, and a restart would never ask for them (Apple `Sync` commits its
   * discovery checkpoint only after every target converges). It closes when
   * a later discovery, run once bucket work is idle, finds nothing.
   */
  private discoveryRound: {
    generation: number
    confirmations: number
    /** The server's date for its last scan: a confirmation asks from here, since the scan includes its own start. */
    scannedAt: number
    /** The hints naming what it found are here, so nothing is left to wait for but the buckets themselves. */
    hinted: boolean
    timer?: ReturnType<typeof setTimeout>
  } | null = null
  /** Hints heard in all: a discovery compares it to see whether its own came. The server sends them ahead of its answer. */
  private hintsHeard = 0
  /** Discovery answered on this connection. Until then the global date waits, as during a round. */
  private discoveryAnswered = false
  /** The newest date applied while the global date waited. */
  private heldDate = 0
  private deferredReplay: Promise<void> | null = null
  private discoveryRetry: ReturnType<typeof setTimeout> | undefined
  /** Consecutive failed discovery attempts; at `maxRetryAttempts` discovery stalls. */
  private discoveryFailures = 0
  private discoveryStall: SyncBucketStall | undefined
  private isCatchingUp = false

  constructor(options: SyncEngineOptions) {
    this.db = options.db
    this.client = options.client
    this.log = options.logger ?? new Log("RealtimeV2.Sync")
    this.storage = options.storage ?? new DbSyncStorage(options.db, this.log)
    this.now = options.now ?? (() => Math.floor(Date.now() / 1_000))
    this.limiter = new FetchLimiter(options.maxConcurrentFetches ?? 4)
    this.retryDelaysMs =
      options.retryDelaysMs ?? [1_000, 2_000, 4_000, 8_000, 16_000, 30_000]
    this.maxRetryAttempts = Math.max(1, options.maxRetryAttempts ?? 8)
    this.onBucketStalled = options.onBucketStalled
    this.discoveryConfirmDelayMs = options.discoveryConfirmDelayMs ?? 2_000
    this.discoveryRetryDelayMs = options.discoveryRetryDelayMs ?? 30_000
    this.onCatchUpChanged = options.onCatchUpChanged
    this.startFromSnapshot = options.startFromSnapshot ?? false
    this.onAccountRepaired = options.onAccountRepaired
  }

  /**
   * True from a connection opening until what changed while away has been
   * asked for and applied, once per connection: live updates that follow do
   * not set it again. A stalled bucket no longer counts (`stalledBuckets`).
   */
  get catchingUp() {
    return this.isCatchingUp
  }

  private setCatchingUp(value: boolean) {
    if (this.isCatchingUp === value) return
    this.isCatchingUp = value
    this.onCatchUpChanged?.()
  }

  private settleCatchUp() {
    if (!this.isCatchingUp || this.discoveryTask || this.discoveryRetry) return
    for (const work of this.workById.values()) if (!work.stalled && isUnfinished(work)) return
    // Discovery found updates, and the hints naming their buckets are still on the way. Once they came and their
    // buckets are done, so is catching up: the confirmation that follows is a check, not something to wait for.
    if (this.discoveryRound && !this.discoveryRound.hinted && this.canConfirm(this.discoveryRound)) return
    this.setCatchingUp(false)
  }

  /** Buckets that stopped retrying, with why. See `SyncBucketStall`. */
  stalledBuckets(): SyncBucketStall[] {
    const stalls = Array.from(this.workById.values()).flatMap((work) =>
      work.stalled ? [{ ...work.stalled }] : [],
    )
    const discovery = this.discoveryStall
    if (discovery && !stalls.some((stall) => stall.bucketId === discovery.bucketId)) stalls.push({ ...discovery })
    return stalls
  }

  /** Give every stalled bucket, and a stalled discovery, a fresh retry budget and start it again. */
  retryStalledBuckets() {
    for (const work of this.workById.values()) {
      if (!work.stalled) continue
      work.stalled = undefined
      work.retryAttempt = 0
      work.fetchLatest = true
      this.startWork(work)
    }
    if (!this.discoveryStall || !this.connected || this.stopped) return
    this.discoveryStall = undefined
    this.discoveryFailures = 0
    this.setCatchingUp(true)
    this.startDiscovery(this.connectionGeneration)
  }

  async connectionOpened() {
    this.connected = true
    this.stopped = false
    const generation = ++this.connectionGeneration
    this.discoveryAnswered = false
    // Pushed on the last connection and still waiting for a change before it: its copy of a message is from then, and
    // would undo a reaction pushed since. It is fetched (`targetSeq` stays), as the server has it now.
    for (const work of this.workById.values()) work.buffered.clear()
    this.setCatchingUp(true)
    // Not the end: each read below initializes again, under its own bounded retries.
    await this.storage.initialize().catch((error: unknown) => {
      this.log.warn("sync.state.read_failed", { error })
    })
    await this.replayDeferredOnce()
    if (!this.isCurrentConnection(generation)) return

    // Each connection gets a fresh retry budget for every bucket.
    for (const work of this.workById.values()) {
      if (work.stalled) work.fetchLatest = true
      work.stalled = undefined
      work.retryAttempt = 0
    }
    this.discoveryStall = undefined
    this.discoveryFailures = 0
    this.readAccount()
    for (const work of this.workById.values()) this.startWork(work)
    this.startDiscovery(generation)
  }

  private startDiscovery(generation: number) {
    const task = this.discoverBuckets(generation)
    this.discoveryTask = task
    void task.catch((error: unknown) => {
      this.log.error("sync.discovery.crashed", { error })
    }).finally(() => {
      if (this.discoveryTask !== task) return
      this.discoveryTask = null
      this.settleCatchUp()
    })
  }

  connectionInterrupted() {
    this.connected = false
    this.discoveryAnswered = false
    this.connectionGeneration += 1
    this.clearRetryTimers()
    // No callback: the connection's own state change says it.
    this.isCatchingUp = false
  }

  async stop() {
    this.stopped = true
    this.connected = false
    this.connectionGeneration += 1
    this.clearRetryTimers()
    this.isCatchingUp = false
    await this.idle()
  }

  /**
   * Raw rows of kinds that gained a model replay into it before any newer
   * update of the same kind is applied, once per engine. A failure leaves
   * the rows stored for the next start.
   */
  private replayDeferredOnce() {
    this.deferredReplay ??= replayProjectedDeferredUpdates(this.db).then(
      (report) => {
        if (report.applied > 0 || report.retained > 0) {
          this.log.debug("sync.deferred.replayed", report)
        }
      },
      (error: unknown) => {
        this.log.warn("sync.deferred.replay-failed", { error })
      },
    )
    return this.deferredReplay
  }

  /** Wrap a page or repair so it applies nothing if the bucket's chat or space was purged after `since`, when it was asked for. */
  private fencedApply(key: SyncBucketKey, since: number, apply: () => void) {
    const state = { fenced: false }
    return {
      state,
      apply: () => {
        if (wasPurgedSince(this.db, syncBucketId(key), since)) {
          state.fenced = true
          throw new SyncBucketAccessLost(syncBucketId(key))
        }
        apply()
      },
    }
  }

  async processPush(updates: Update[]) {
    await this.replayDeferredOnce()
    const direct: Update[] = []
    const ambiguousBuckets = new Map<string, SyncBucketKey>()

    if (updates.some(isHint)) {
      this.hintsHeard += 1
      if (this.discoveryRound) this.discoveryRound.hinted = true
    }
    for (const update of updates) {
      if (update.update.oneofKind === "userHasNewUpdates") {
        const targetSeq = update.update.userHasNewUpdates.updateSeq
        if (Number.isSafeInteger(targetSeq) && targetSeq > 0) {
          this.requestBucket({ kind: "user" }, targetSeq, false)
        }
        continue
      }
      if (update.update.oneofKind === "chatHasNewUpdates") {
        const key = hintedChatKey(update.update.chatHasNewUpdates)
        if (key) {
          this.requestBucket(
            key,
            update.update.chatHasNewUpdates.updateSeq,
            false,
          )
        }
        continue
      }
      if (update.update.oneofKind === "spaceHasNewUpdates") {
        this.requestBucket(
          {
            kind: "space",
            spaceId: spaceId(update.update.spaceHasNewUpdates.spaceId),
          },
          update.update.spaceHasNewUpdates.updateSeq,
          false,
        )
        continue
      }

      const seq = update.seq ?? 0
      if (seq > 0 && update.update.oneofKind === "userAddedToChat") {
        // The chat itself is in the page's sidecars, not in the update (InlineKit fetches it too).
        this.requestBucket({ kind: "user" }, seq, false)
        continue
      }
      const keys = seq > 0 ? updateBucketKeys(update) : []
      if (keys.length > 1) {
        // The sequence belongs to one of several buckets and the payload does
        // not say which, so it cannot be ordered against either cursor.
        // Applying it now could replay a stale copy over newer state (a
        // duplicate `participantAdd` after its `participantDelete`). Fetch
        // both journals instead; they deliver it in order.
        for (const candidate of keys) {
          ambiguousBuckets.set(
            syncBucketId(candidate),
            candidate,
          )
        }
        continue
      }
      const key = keys[0]
      if (!key) {
        direct.push(update)
        continue
      }

      const work = this.getWork(key)
      work.buffered.set(seq, update)
      this.requestBucket(key, seq, false)
    }

    const pushedChats: { key: SyncBucketKey; seq: number | undefined; known: boolean }[] = []
    try {
      if (direct.length === 0) return
      await this.db.hydrateDeferredUpdatesForMessageKeys(
        deferredMessageKeysFromUpdates(direct),
      )
      await hydrateDeletedMessages(this.db, direct)
      await this.db.commit(() => {
        const known = direct.filter((update) => {
          const chat = pushedChat(update)
          if (!chat?.peerId) return true
          const known = this.db.get(this.db.ref(DbObjectKind.Chat, chatId(chat.id))) !== undefined
          pushedChats.push({ key: { kind: "chat", peer: chat.peerId }, seq: chat.seq, known })
          return known
        })
        applyUpdates(this.db, known, "realtime")
      })
      await this.noteAppliedDate(maxUpdateDate(direct))
    } finally {
      for (const { key, seq, known } of pushedChats) this.requestBucket(key, seq, !known)
      // Fetch every candidate bucket of an ambiguous sequence without
      // applying it to either cursor. Replay is safe; guessing is not.
      for (const key of ambiguousBuckets.values()) {
        this.requestBucket(key, undefined, true)
      }
    }
  }

  /** Read what is new in the account's history. */
  readAccount() {
    this.requestBucket({ kind: "user" }, undefined, true)
  }

  /** Read what is new in a chat's history. */
  readChat(id: ChatID | bigint) {
    this.requestBucket({ kind: "chat", peer: { type: { oneofKind: "chat", chat: { chatId: BigInt(id) } } } }, undefined, true)
  }

  /**
   * The changes in the answer to one of this session's calls, which the server
   * does not push to it. The call applied them; here they take their place in
   * their bucket's order, as pushed ones do (InlineKit sends both through
   * `Sync.process`). Without it the next pushed one looks like it comes after
   * a gap, and waits for a fetch.
   */
  async processAnswer(result: RpcResult["result"]) {
    const sequenced = updatesOfAnswer(result).filter((update) => (update.seq ?? 0) > 0)
    if (sequenced.length > 0) await this.processPush(sequenced)
  }

  /**
   * Test/debug barrier. It waits for current work only; scheduled retry timers
   * intentionally remain outside the barrier.
   */
  async idle() {
    while (true) {
      const tasks = [
        ...Array.from(this.workById.values())
          .map((work) => work.task)
          .filter((task): task is Promise<void> => task != null),
        ...(this.discoveryTask ? [this.discoveryTask] : []),
      ]
      await Promise.allSettled(tasks.length > 0 ? tasks : [this.globalStateTask])
      if (tasks.length === 0) return
    }
  }

  private requestBucket(
    key: SyncBucketKey,
    targetSeq: number | undefined,
    fetchLatest: boolean,
  ) {
    const work = this.getWork(key)
    work.asked += 1
    if (targetSeq != null && targetSeq > 0) {
      work.targetSeq = Math.max(work.targetSeq ?? 0, targetSeq)
    }
    work.fetchLatest ||= fetchLatest
    this.startWork(work)
  }

  private getWork(key: SyncBucketKey) {
    const id = syncBucketId(key)
    let work = this.workById.get(id)
    if (!work) {
      work = {
        key,
        fetchLatest: false,
        asked: 0,
        askedAtFetch: 0,
        buffered: new Map(),
        retryAttempt: 0,
      }
      this.workById.set(id, work)
    }
    return work
  }

  private startWork(work: BucketWork) {
    if (
      !this.connected ||
      this.stopped ||
      work.task ||
      work.retryTimer ||
      work.stalled
    ) {
      return
    }

    const task = this.runWork(work)
    work.task = task
    void task.then(
      () => {
        work.retryAttempt = 0
      },
      (error: unknown) => {
        if (error instanceof SyncBucketAccessLost) {
          work.buffered.clear()
          work.fetchLatest = true
          this.log.debug("sync.bucket.fenced", { bucketKind: work.key.kind })
          return
        }
        if (isRefused(error)) {
          // No access: nothing to retry, and what is stored stays until an update removes it (InlineKit's
          // `resolveInaccessibleBucket`). Asked for again meanwhile, the account may have been added back.
          work.retryAttempt = 0
          this.log.debug("sync.bucket.refused", { bucketKind: work.key.kind })
          if (work.asked > work.askedAtFetch) return
          work.buffered.clear()
          work.targetSeq = undefined
          work.fetchLatest = false
          return
        }
        if (!this.connected || this.stopped) return
        this.log.warn("sync.bucket.paused", {
          bucketKind: work.key.kind,
          error,
        })
        this.scheduleRetry(work, error)
      },
    ).finally(() => {
      if (work.task === task) work.task = undefined
      if (
        !work.retryTimer &&
        !work.stalled &&
        (work.fetchLatest || work.targetSeq != null)
      ) {
        this.startWork(work)
      }
      this.confirmDiscoveryWhenIdle()
      this.settleCatchUp()
      this.storeHeldDate().catch((error: unknown) => this.log.warn("sync.date.not_stored", { error }))
    })
  }

  private async runWork(work: BucketWork) {
    while (this.connected && !this.stopped) {
      const since = changeRevision(this.db)
      let state = await this.storage.getBucketState(work.key)
      this.discardBufferedThrough(work, state.seq)
      // With the chat its cursor went too, so its first record would follow, also when it was on its way before the
      // loss. The server says whether the account is in again.
      const lost = state.seq === 0 && wasPurgedSince(this.db, syncBucketId(work.key), 0)
      const contiguous = lost ? [] : this.takeContiguousUpdates(work, state.seq)
      if (contiguous.length > 0) {
        const heard = { updates: contiguous, sidecars: undefined, seq: contiguous.at(-1)!.seq!, date: 0, since }
        state = (await this.commitBucketPages(work.key, state, [heard], "realtime")).state
        if (work.targetSeq != null && work.targetSeq <= state.seq) work.targetSeq = undefined
        continue
      }

      if (work.targetSeq != null && work.targetSeq <= state.seq) {
        work.targetSeq = undefined
      }
      if (!work.fetchLatest && work.targetSeq == null) return

      const requestedLatest = work.fetchLatest
      const targetSeq = work.targetSeq
      const startSeq = state.seq
      work.askedAtFetch = work.asked
      // Asked for the latest again meanwhile, it is read again: this answer may be from before that.
      work.fetchLatest = false
      try {
        state = await this.fetchBucket(work.key)
      } catch (error) {
        work.fetchLatest ||= requestedLatest
        throw error
      }
      if (work.targetSeq != null && work.targetSeq <= state.seq) {
        work.targetSeq = undefined
      }
      if (
        targetSeq != null &&
        state.seq === startSeq &&
        work.targetSeq === targetSeq
      ) {
        // The server declared the bucket complete below the target it
        // hinted. Fetching again at once would spin; fail the run so it
        // backs off and counts toward the retry cap.
        throw new InvalidSyncEnvelope(
          `final page at ${state.seq} is below target ${targetSeq}`,
        )
      }
    }
  }

  /**
   * Read a bucket through what the server has now, not just through what was
   * heard of. A page with an end is older than the moment it is asked for:
   * it brings back what has changed since (a chat read here meanwhile is
   * marked unread again), and nothing says there is more.
   *
   * A page of the account's history can be overtaken by a change made here
   * (`isOvertaken`). It waits then for the one after it, which has the
   * change, and both are stored in one step: `READS` pages at most, and the
   * last one is taken as it is. The same page is not asked for again.
   */
  private async fetchBucket(key: SyncBucketKey) {
    // A stretch of a chat or a space the server does not replay in one go (`TOO_LONG`) is read in slices.
    let sliceEnd: number | undefined
    let waiting: FetchedPage[] = []

    while (this.connected && !this.stopped) {
      const since = changeRevision(this.db)
      const state = await this.storage.getBucketState(key)
      const startSeq = waiting.at(-1)?.seq ?? state.seq
      // No page and no snapshot was ever stored: both leave their date.
      if (this.startFromSnapshot && key.kind === "user" && startSeq === 0 && state.date === 0) return await this.repairUserBucket(0)
      const input: RpcCall["input"] = {
        oneofKind: "getUpdates",
        getUpdates: {
          bucket: protocolUpdateBucket(key),
          startSeq: BigInt(startSeq),
          totalLimit:
            startSeq === 0 && sliceEnd == null
              ? coldStartTotalLimit
              : maxTotalUpdates,
          seqEnd: BigInt(sliceEnd ?? 0),
          limit: updatesPageLimit,
        },
      }
      const result = await this.limiter.run(() =>
        this.client.callRpc(Method.GET_UPDATES, input, {
          timeoutMs: rpcTimeoutMs,
        }),
      )
      if (!result || result.oneofKind !== "getUpdates") {
        throw new InvalidSyncEnvelope("getUpdates returned the wrong result")
      }

      const payload = result.getUpdates
      if (payload.resultType === GetUpdatesResult_ResultType.TOO_LONG) {
        const serverSeq = Number(payload.seq)
        if (serverSeq <= startSeq) {
          throw new InvalidSyncEnvelope(
            `TOO_LONG did not advance beyond ${startSeq}`,
          )
        }
        if (startSeq === 0 && key.kind === "chat") {
          return await this.repairChatBucket(
            key,
            serverSeq,
            Number(payload.date),
          )
        }
        // The lists show the account while it catches up, and would go through all of it: the state now replaces it, as on the Mac.
        if (key.kind === "user") return await this.repairUserBucket(serverSeq)
        const nextSliceEnd = Math.min(
          serverSeq,
          startSeq + maxTotalUpdates,
        )
        if (sliceEnd != null && nextSliceEnd === sliceEnd) {
          // A bounded range is still TOO_LONG: the server's journal cannot
          // replay it (a gap or expired history). Replace the bucket's state
          // with an authoritative snapshot, as the Swift engine does.
          return await this.repairBucket(
            key,
            serverSeq,
            Number(payload.date),
          )
        }
        sliceEnd = nextSliceEnd
        continue
      }

      const requiresRepair = this.validateEnvelope(payload, startSeq)
      if (requiresRepair) {
        return await this.repairBucket(
          key,
          Number(payload.seq),
          Number(payload.date),
        )
      }

      const endSeq = Number(payload.seq)
      if (endSeq === startSeq && payload.final === false) {
        throw new InvalidSyncEnvelope("non-final getUpdates page made no progress")
      }
      const pages = [
        ...waiting,
        {
          updates: payload.updates.slice().sort((left, right) => (left.seq ?? 0) - (right.seq ?? 0)),
          sidecars: payload.sidecars,
          seq: endSeq,
          date: Number(payload.date),
          since,
        },
      ]
      if (key.kind === "user" && pages.length < READS && isOvertaken(this.db, updatesOf(pages), since)) {
        waiting = pages
        if (payload.final) sliceEnd = undefined
        continue
      }
      waiting = []
      const page = await this.commitBucketPages(key, state, pages, "syncCatchup")

      if (payload.final === false) continue
      // What overtook a page taken all the same is recorded after its end.
      if (sliceEnd == null && !page.overtaken) return page.state
      sliceEnd = undefined
    }

    throw new Error("Bucket fetch interrupted")
  }

  private validateEnvelope(payload: GetUpdatesResult, startSeq: number) {
    if (
      payload.resultType !== GetUpdatesResult_ResultType.SLICE &&
      payload.resultType !== GetUpdatesResult_ResultType.EMPTY
    ) {
      throw new InvalidSyncEnvelope(
        `invalid result type ${payload.resultType}`,
      )
    }

    const endSeq = Number(payload.seq)
    if (!Number.isSafeInteger(endSeq) || endSeq < startSeq) {
      throw new InvalidSyncEnvelope("getUpdates moved backwards")
    }

    const accounted = new Set<number>()
    for (const update of payload.updates) {
      const seq = update.seq
      if (
        seq == null ||
        seq <= startSeq ||
        seq > endSeq ||
        accounted.has(seq)
      ) {
        throw new InvalidSyncEnvelope(
          `invalid or duplicate update sequence ${seq}`,
        )
      }
      accounted.add(seq)
    }

    let requiresRepair = false
    for (const skipped of payload.skippedSequences) {
      const seq = Number(skipped.seq)
      if (
        !Number.isSafeInteger(seq) ||
        seq <= startSeq ||
        seq > endSeq ||
        accounted.has(seq)
      ) {
        throw new InvalidSyncEnvelope(
          `invalid or duplicate skipped sequence ${seq}`,
        )
      }
      accounted.add(seq)

      if (
        skipped.reason ===
        SyncSkippedSequence_Reason.SNAPSHOT_REPAIR_REQUIRED
      ) {
        requiresRepair = true
      } else if (
        skipped.reason !==
        SyncSkippedSequence_Reason.IRRELEVANT_TO_BUCKET
      ) {
        throw new InvalidSyncEnvelope(
          `unknown skipped sequence reason ${skipped.reason}`,
        )
      }
    }

    if (accounted.size !== endSeq - startSeq) {
      throw new InvalidSyncEnvelope(
        `page advanced ${endSeq - startSeq} sequences but accounted for ${accounted.size}`,
      )
    }
    return requiresRepair
  }

  /** Store what follows the stored state, in one step. */
  private async commitBucketPages(
    key: SyncBucketKey,
    previous: SyncBucketCursor,
    pages: readonly FetchedPage[],
    source: "realtime" | "syncCatchup",
  ): Promise<{ state: SyncBucketCursor; overtaken: boolean }> {
    const { seq, since } = pages.at(-1)!
    const updates = updatesOf(pages)
    const next = {
      seq,
      date: Math.max(previous.date, ...pages.map(({ date }) => date), maxUpdateDate(updates)),
    }
    await this.db.hydrateDeferredUpdatesForMessageKeys(
      deferredMessageKeysFromUpdates(updates),
    )
    await hydrateDeletedMessages(this.db, updates)
    let overtaken = false
    const fence = this.fencedApply(key, pages[0]!.since, () => {
      overtaken = key.kind === "user" && isOvertaken(this.db, updates, since)
      this.db.batch(() => {
        for (const page of pages) applyUpdateSidecars(this.db, page.sidecars, page.since)
        this.certifyNewMessages(key, updates)
        if (key.kind === "chat") countUnread(this.db, key.peer, updates, seq)
        applyUpdates(this.db, updates, source, since)
      })
    })
    const apply = fence.apply
    const committed = this.storage.commitBucketState
      ? await this.storage.commitBucketState(key, next, apply)
      : await (async () => {
          apply()
          await this.db.flushPersistence()
          return await this.storage.setBucketState(key, next)
        })()
    if (!committed) {
      if (fence.state.fenced) throw new SyncBucketAccessLost(syncBucketId(key))
      throw new Error("Could not persist sync cursor")
    }
    if (key.kind === "user") this.readRegainedChats(updates)
    await this.noteAppliedDate(next.date)
    this.log.debug("sync.bucket.committed", {
      bucketKind: key.kind,
      source,
      updateCount: updates.length,
      previousSeq: previous.seq,
      nextSeq: next.seq,
    })
    return { state: next, overtaken }
  }

  /**
   * The account was added to these chats. The hint naming one is best effort,
   * and what it brought may have gone again with an earlier removal.
   */
  private readRegainedChats(updates: readonly Update[]) {
    for (const { update } of updates) {
      if (update.oneofKind !== "userAddedToChat") continue
      this.readChat(update.userAddedToChat.chatId)
    }
  }

  /** A chat's page continues where its cursor was, so the new messages in it follow the last one stored with none missing. */
  private certifyNewMessages(key: SyncBucketKey, updates: readonly Update[]) {
    if (key.kind !== "chat") return
    const byChat = new Map<ChatID, MessageID[]>()
    for (const { update } of updates) {
      if (update.oneofKind !== "newMessage" || !update.newMessage.message) continue
      const { chatId: id, id: message } = update.newMessage.message
      const ids = byChat.get(chatId(id)) ?? []
      ids.push(messageId(message))
      byChat.set(chatId(id), ids)
    }
    for (const [id, messages] of byChat) this.db.certifyInOrder(id, messages)
  }

  private repairBucket(
    key: SyncBucketKey,
    targetSeq: number,
    targetDate: number,
  ): Promise<SyncBucketCursor> {
    if (key.kind === "chat") {
      return this.repairChatBucket(key, targetSeq, targetDate)
    }
    if (key.kind === "space") {
      return this.repairSpaceBucket(key, targetSeq, targetDate)
    }
    return this.repairUserBucket(targetSeq)
  }

  /**
   * The user bucket's snapshot, as `Sync.repairUserBucket` in the Swift
   * engine builds it: a checkpoint of the user sequence taken first, then
   * the chat list, the current user and their settings. The cursor moves to the checkpoint,
   * so updates that land while the snapshot is fetched are replayed after
   * it (replay is idempotent). The list is complete: a space or chat that was
   * here before and is not in it was lost during the gap (InlineKit's
   * `rebuildActiveCatalog` takes it off the lists).
   *
   * What changed here while the list was on its way stays, and which of the
   * two is newer the list does not say. No record may: both can be from before
   * the checkpoint. A list asked for now does, so it is read again.
   *
   * On a device that was never read (`targetSeq` 0) there is nothing to
   * repair: a chat opened meanwhile keeps what its own page proved, and the
   * settings are asked for by who shows them.
   */
  private async repairUserBucket(
    targetSeq: number,
  ): Promise<SyncBucketCursor> {
    const key: SyncBucketKey = { kind: "user" }
    const checkpointResult = await this.limiter.run(() =>
      this.client.callRpc(
        Method.GET_UPDATES_STATE,
        { oneofKind: "getUpdatesState", getUpdatesState: {} },
        { timeoutMs: rpcTimeoutMs },
      ),
    )
    if (
      !checkpointResult ||
      checkpointResult.oneofKind !== "getUpdatesState"
    ) {
      throw new SnapshotRepairRequired("user checkpoint failed")
    }
    const checkpoint = checkpointResult.getUpdatesState
    if (checkpoint.seq == null) {
      throw new SyncRepairUnavailable(
        "the server does not report the user bucket sequence",
      )
    }
    const checkpointDate = Number(checkpoint.date)
    if (checkpoint.seq < targetSeq || !(checkpointDate > 0)) {
      throw new SnapshotRepairRequired(
        `user checkpoint ${checkpoint.seq} is behind ${targetSeq}`,
      )
    }

    const listed = this.listedCatalog()
    const catalog = getChats()
    const asked = changeRevision(this.db)
    const settings = targetSeq > 0 ? getUserSettings() : undefined
    const [chatsResult, meResult, settingsResult] = await Promise.all([
      this.readChatList(),
      this.limiter.run(() =>
        this.client.callRpc(
          Method.GET_ME,
          { oneofKind: "getMe", getMe: GetMeInput.create() },
          { timeoutMs: rpcTimeoutMs },
        ),
      ),
      // The lists do not wait for these: without an answer, the settings stay as they are.
      settings &&
        this.limiter
          .run(() => this.client.callRpc(settings.method, settings.input(), { timeoutMs: rpcTimeoutMs }))
          .catch((error: unknown) => void this.log.warn("sync.settings.not_read", { error })),
    ])
    if (!meResult || meResult.oneofKind !== "getMe") {
      throw new SnapshotRepairRequired("getMe repair failed")
    }

    const next = { seq: checkpoint.seq, date: checkpointDate }
    await this.commitRepair(key, next, changeRevision(this.db), () => {
      catalog.apply(chatsResult, this.db, asked)
      getMe().apply(meResult, this.db)
      if (settingsResult) settings?.apply(settingsResult, this.db)
      // A catalog proves no history interval, and the user bucket's gap may
      // have hidden chat-bucket work: every chat's coverage starts over
      // (InlineKit's root repair does the same).
      for (const chat of chatsResult.getChats.chats) {
        if (targetSeq > 0) this.db.resetHistoryCoverage(chatId(chat.id))
        listed.chats.delete(chatId(chat.id))
      }
      for (const space of chatsResult.getChats.spaces) listed.spaces.delete(spaceId(space.id))
      for (const id of listed.spaces) purgeSpace(this.db, id)
      for (const id of listed.chats) purgeChat(this.db, id)
    })
    for (let reads = 1; catalog.stale && reads < READS; reads += 1) {
      const since = changeRevision(this.db)
      const result = await this.readChatList()
      await this.commitRepair(key, next, changeRevision(this.db), () => catalog.apply(result, this.db, since))
    }
    if (targetSeq > 0) this.onAccountRepaired?.()
    this.log.debug("sync.bucket.repaired", {
      bucketKind: key.kind,
      chatCount: chatsResult.getChats.chats.length,
      nextSeq: next.seq,
    })
    return next
  }

  private async readChatList() {
    const result = await this.limiter.run(() =>
      this.client.callRpc(
        Method.GET_CHATS,
        { oneofKind: "getChats", getChats: GetChatsInput.create() },
        { timeoutMs: rpcTimeoutMs },
      ),
    )
    if (!result || result.oneofKind !== "getChats") {
      throw new SnapshotRepairRequired("getChats repair failed")
    }
    await this.db.hydrateDeferredUpdatesForMessageKeys(result.getChats.messages.map(protocolMessageKey))
    return result
  }

  /**
   * What is stored of the kind the server's chat list names: the account's
   * spaces, and the chats it has a dialog with. Not reply threads (the list
   * has only some), nor a chat the server has yet to make.
   */
  private listedCatalog() {
    const spaces = new Set(this.db.queryCollection(DbQueryPlanType.Objects, DbObjectKind.Space, () => true).map((space) => space.id))
    const chats = new Set<ChatID>()
    for (const { chatId: id } of this.db.queryCollection(DbQueryPlanType.Objects, DbObjectKind.Dialog, () => true)) {
      const chat = this.db.get(this.db.ref(DbObjectKind.Chat, id))
      if (chat && chat.parentChatId == null && chat.createState == null) chats.add(id)
    }
    return { spaces, chats }
  }

  /**
   * The space bucket's snapshot, as `Sync.repairSpaceBucket` in the Swift
   * engine: the space, the account's membership and the space settings,
   * then the cursor at the server's target. The member roster is not part
   * of the snapshot; the space is marked as needing it.
   */
  private async repairSpaceBucket(
    key: Extract<SyncBucketKey, { kind: "space" }>,
    targetSeq: number,
    targetDate: number,
  ): Promise<SyncBucketCursor> {
    const since = changeRevision(this.db)
    const result = await this.limiter.run(() =>
      this.client.callRpc(
        Method.GET_SPACE,
        {
          oneofKind: "getSpace",
          getSpace: { spaceId: BigInt(key.spaceId) },
        },
        { timeoutMs: rpcTimeoutMs },
      ),
    )
    if (!result || result.oneofKind !== "getSpace") {
      throw new SnapshotRepairRequired("getSpace repair failed")
    }
    const space = result.getSpace.space
    if (!space || String(space.id) !== String(key.spaceId)) {
      throw new SnapshotRepairRequired(
        "space repair snapshot does not match the bucket",
      )
    }
    const next = { seq: targetSeq, date: targetDate }
    const { membership, settings } = result.getSpace
    await this.commitRepair(key, next, since, () => {
      upsertSpace(this.db, space)
      // The account's own membership and the settings come with the
      // snapshot; the roster does not, so it is marked incomplete (InlineKit
      // `applySpaceRepair`).
      if (membership && String(membership.spaceId) === String(key.spaceId)) {
        reconcileSpaceMember(this.db, membership)
      }
      if (settings) {
        applySpaceSettings(this.db, { ...settings, spaceId: space.id })
      }
      const stored = this.db.get(this.db.ref(DbObjectKind.Space, key.spaceId))
      if (stored) {
        this.db.replace({ ...stored, memberRosterComplete: false })
      }
    })
    this.log.debug("sync.bucket.repaired", {
      bucketKind: key.kind,
      nextSeq: next.seq,
    })
    return next
  }

  /** Commit a repair snapshot and its cursor in one transaction. */
  private async commitRepair(
    key: SyncBucketKey,
    next: SyncBucketCursor,
    since: number,
    apply: () => void,
  ) {
    const fence = this.fencedApply(key, since, () => this.db.batch(apply))
    const applyInBatch = fence.apply
    const committed = this.storage.commitBucketState
      ? await this.storage.commitBucketState(key, next, applyInBatch)
      : await (async () => {
          applyInBatch()
          await this.db.flushPersistence()
          return await this.storage.setBucketState(key, next)
        })()
    if (!committed) {
      if (fence.state.fenced) throw new SyncBucketAccessLost(syncBucketId(key))
      throw new Error("Could not persist repaired sync cursor")
    }
    await this.noteAppliedDate(next.date)
  }

  private async repairChatBucket(
    key: Extract<SyncBucketKey, { kind: "chat" }>,
    targetSeq: number,
    targetDate: number,
  ): Promise<SyncBucketCursor> {
    const peerId = protocolInputPeer(key.peer)
    if (!peerId) throw new SnapshotRepairRequired("invalid chat peer")
    const since = changeRevision(this.db)
    // What is here now and not in the snapshot is gone. What comes from here on (the answer to a send) stays.
    const storedId = chatIdForPeer(this.db, peerId)
    const knownBefore = storedId && (await this.db.newestStoredMessage(storedId))

    const chatResult = await this.limiter.run(() =>
      this.client.callRpc(
        Method.GET_CHAT,
        {
          oneofKind: "getChat",
          getChat: { peerId, includeRecentMessages: false },
        },
        { timeoutMs: rpcTimeoutMs },
      ),
    )
    if (!chatResult || chatResult.oneofKind !== "getChat") {
      throw new SnapshotRepairRequired("getChat repair failed")
    }

    const historyResult = await this.limiter.run(() =>
      this.client.callRpc(
        Method.GET_CHAT_HISTORY,
        {
          oneofKind: "getChatHistory",
          getChatHistory: {
            peerId,
            mode: GetChatHistoryMode.HISTORY_MODE_LATEST,
            limit: repairHistoryLimit,
          },
        },
        { timeoutMs: rpcTimeoutMs },
      ),
    )
    if (!historyResult || historyResult.oneofKind !== "getChatHistory") {
      throw new SnapshotRepairRequired("getChatHistory repair failed")
    }
    if (!chatResult.getChat.chat || !chatResult.getChat.dialog) {
      throw new SnapshotRepairRequired("chat repair snapshot is incomplete")
    }

    const repairedId = chatId(chatResult.getChat.chat.id)
    const pagesRead = [historyResult.getChatHistory]
    const messages = historyResult.getChatHistory.messages.slice()
    const proven = provenRanges({ mode: "latest", limit: repairHistoryLimit }, messages.map((message) => message.id)) ?? []
    // An open chat that followed its newest message goes on following: the pages before, until they meet its list.
    const followed = this.db.residentMessageWindowFollowed(repairedId)?.through
    for (let pages = 1; followed != null && pages < REPAIR_PAGES; pages += 1) {
      const from = proven.at(-1)?.[0]
      if (from == null || from <= followed + 1n) break
      const older = await this.limiter
        .run(() =>
          this.client.callRpc(
            Method.GET_CHAT_HISTORY,
            {
              oneofKind: "getChatHistory",
              getChatHistory: { peerId, mode: GetChatHistoryMode.HISTORY_MODE_OLDER, beforeId: from, limit: repairHistoryLimit },
            },
            { timeoutMs: rpcTimeoutMs },
          ),
        )
        // The latest page is enough for a repair: the list then says there is more.
        .catch(() => undefined)
      if (older?.oneofKind !== "getChatHistory") break
      const page = older.getChatHistory.messages
      const range = provenRanges({ mode: "older", beforeId: from, limit: repairHistoryLimit }, page.map((message) => message.id))?.[0]
      if (!range) break
      pagesRead.push(older.getChatHistory)
      messages.push(...page)
      proven.push(range)
    }

    const next = { seq: targetSeq, date: targetDate }
    await this.db.hydrateDeferredUpdatesForMessageKeys([
      ...(chatResult.getChat.anchorMessage
        ? [protocolMessageKey(chatResult.getChat.anchorMessage)]
        : []),
      ...messages.map(protocolMessageKey),
    ])
    const applyRepair = () => {
      this.db.batch(() => {
        const broken = this.db.residentMessageWindowFollowed(repairedId)?.hole
        if (chatResult.getChat.user) upsertUser(this.db, chatResult.getChat.user)
        upsertChat(this.db, chatResult.getChat.chat!)
        upsertDialog(this.db, chatResult.getChat.dialog!, chatResult.getChat.chat, { asked: since })
        if (chatResult.getChat.anchorMessage) {
          upsertMessage(this.db, chatResult.getChat.anchorMessage)
        }
        for (const message of messages) {
          upsertMessage(this.db, message)
        }
        for (const page of pagesRead) applyPageAcks(this.db, repairedId, page)

        // The bucket skipped who came and went (InlineKit marks it too).
        markRosterIncomplete(this.db, repairedId)
        // The bucket skipped history: nothing certified before survives.
        // The pages fetched for the repair are themselves a proof.
        this.db.resetHistoryCoverage(repairedId)
        if (
          proven.length > 0 &&
          messages.every((message) => String(message.chatId) === repairedId)
        ) {
          this.db.admitHistoryPage(
            repairedId,
            proven,
            messages.map((message) => messageId(message.id)),
            knownBefore,
          )
          // This user's send sits past a hole that no update will fill any more: the window starts over at the page.
          if (broken) {
            this.db.replaceResidentMessageWindowWithLatest(
              repairedId,
              messages.map((message) => messageKey(repairedId, messageId(message.id))),
            )
          }
        }
        const chat = this.db.get(
          this.db.ref(DbObjectKind.Chat, repairedId),
        )
        if (chat?.lastMsgId != null && !this.db.get(this.db.ref(DbObjectKind.Message, messageKey(repairedId, chat.lastMsgId)))) {
          const { lastMsgId, date } = chatResult.getChat.chat!
          const last = lastMsgId == null ? undefined : messageId(lastMsgId)
          const lastRow = last && this.db.get(this.db.ref(DbObjectKind.Message, messageKey(repairedId, last)))
          this.db.replace({ ...chat, lastMsgId: last, date: lastRow?.date ?? (date == null ? chat.date : Number(date)) })
        }
        setPins(this.db, repairedId, chatResult.getChat.pinnedMessageIds)
      })
    }
    const fence = this.fencedApply(key, since, applyRepair)
    const committed = this.storage.commitBucketState
      ? await this.storage.commitBucketState(
          key,
          next,
          fence.apply,
        )
      : await (async () => {
          fence.apply()
          await this.db.flushPersistence()
          return await this.storage.setBucketState(key, next)
        })()
    if (!committed) {
      if (fence.state.fenced) throw new SyncBucketAccessLost(syncBucketId(key))
      throw new Error("Could not persist repaired sync cursor")
    }
    await this.noteAppliedDate(targetDate)
    this.log.debug("sync.bucket.repaired", {
      bucketKind: key.kind,
      messageCount: messages.length,
      nextSeq: next.seq,
    })
    return next
  }

  private takeContiguousUpdates(work: BucketWork, startSeq: number) {
    const updates: Update[] = []
    let seq = startSeq + 1
    while (true) {
      const update = work.buffered.get(seq)
      if (!update) return updates
      updates.push(update)
      work.buffered.delete(seq)
      seq += 1
    }
  }

  private discardBufferedThrough(work: BucketWork, seq: number) {
    for (const bufferedSeq of work.buffered.keys()) {
      if (bufferedSeq <= seq) work.buffered.delete(bufferedSeq)
    }
  }

  private async discoverBuckets(generation: number) {
    let state: SyncState | undefined
    const delays = [0, 1_000, 2_000, 5_000]

    for (let attempt = 0; attempt < delays.length; attempt += 1) {
      if (!this.isCurrentConnection(generation)) return
      const delay = delays[attempt] ?? 0
      if (delay > 0) {
        await new Promise<void>((resolve) =>
          setTimeout(resolve, delay),
        )
      }
      if (!this.isCurrentConnection(generation)) return

      try {
        state ??= await this.preparedGlobalState()
        const round = this.discoveryRound?.generation === generation ? this.discoveryRound : undefined
        const heard = this.hintsHeard
        const asked = Math.max(state.lastSyncDate, round?.scannedAt ?? 0)
        const result = await this.client.callRpc(
          Method.GET_UPDATES_STATE,
          {
            oneofKind: "getUpdatesState",
            getUpdatesState: {
              date: BigInt(asked),
            },
          },
          { timeoutMs: rpcTimeoutMs },
        )
        if (!result || result.oneofKind !== "getUpdatesState") {
          throw new Error("getUpdatesState returned the wrong result")
        }
        if (!this.isCurrentConnection(generation)) return
        const scannedAt = Number(result.getUpdatesState.date)
        if (scannedAt < asked) {
          // The server's own time, and nothing was looked up: the date here is in the future, from a clock that was
          // ahead when it was made. It would find nothing until then. The server's time takes its place, going back too.
          this.log.warn("sync.date.ahead", { seconds: asked - scannedAt })
          this.closeDiscoveryRound()
          state = { lastSyncDate: Math.max(0, scannedAt - initialLookbackSeconds) }
          const { lastSyncDate } = state
          await this.writeSyncDate(() => lastSyncDate)
          attempt = -1
          continue
        }
        if (result.getUpdatesState.updatesFound === false) {
          this.closeDiscoveryRound()
          this.discoveryAnswered = true
          await this.advanceSyncDate(scannedAt)
          await this.storeHeldDate()
        } else {
          this.discoveryRound = {
            generation,
            confirmations: round ? round.confirmations + 1 : 0,
            scannedAt,
            hinted: this.hintsHeard > heard,
          }
          this.discoveryAnswered = true
          this.confirmDiscoveryWhenIdle()
        }
        this.discoveryFailures = 0
        return
      } catch (error) {
        if (!this.isCurrentConnection(generation)) return
        this.discoveryFailures += 1
        if (this.discoveryFailures >= this.maxRetryAttempts) {
          const key: SyncBucketKey = { kind: "user" }
          this.discoveryStall = {
            bucketId: syncBucketId(key),
            key,
            reason: "retry-limit",
            attempts: this.discoveryFailures,
            error,
          }
          this.reportStall(this.discoveryStall)
          return
        }
        if (attempt === delays.length - 1) {
          this.log.warn("sync.discovery.failed", { error })
          // Chats and spaces may be behind without knowing it: ask again later, not only on the next connection.
          this.discoveryRetry = setTimeout(() => {
            this.discoveryRetry = undefined
            if (this.isCurrentConnection(generation)) this.startDiscovery(generation)
          }, this.discoveryRetryDelayMs)
        }
      }
    }
  }

  private async preparedGlobalState() {
    let state = await this.storage.getState()
    const now = this.now()
    if (
      state.lastSyncDate === 0 ||
      now - state.lastSyncDate > staleStateSeconds
    ) {
      state = {
        lastSyncDate: Math.max(0, now - initialLookbackSeconds),
      }
      if (!(await this.storage.setState(state))) {
        throw new Error("Could not persist initial sync state")
      }
    }
    return state
  }

  private closeDiscoveryRound() {
    if (this.discoveryRound?.timer) clearTimeout(this.discoveryRound.timer)
    this.discoveryRound = null
  }

  /** Whether this round may still ask again. A stall or enough confirmations ends that until the next connection. */
  private canConfirm(round: { generation: number; confirmations: number }) {
    if (!this.isCurrentConnection(round.generation) || this.discoveryStall) return false
    if (round.confirmations >= maxDiscoveryConfirmations) return false
    for (const work of this.workById.values()) if (work.stalled) return false
    return true
  }

  /**
   * Once no bucket is fetching, retrying or waiting, ask again whether
   * anything is left. A stalled bucket keeps the round open (and the date
   * held) until the next connection; so does a server that keeps finding
   * updates after a few confirmations.
   */
  private confirmDiscoveryWhenIdle() {
    const round = this.discoveryRound
    if (!round || round.timer || this.discoveryRetry || !this.canConfirm(round)) return
    for (const work of this.workById.values()) if (isUnfinished(work)) return
    // A short wait: the server's hints for the buckets it found follow its answer.
    round.timer = setTimeout(() => {
      round.timer = undefined
      if (this.discoveryRound !== round || this.discoveryTask || !this.isCurrentConnection(round.generation)) return
      for (const work of this.workById.values()) if (isUnfinished(work)) return
      this.startDiscovery(round.generation)
    }, this.discoveryConfirmDelayMs)
  }

  /**
   * Through when things are applied here. Not yet the date to ask from: see
   * `storeHeldDate`. One that could not be stored fails nothing: what it is
   * for is stored already, and an older date only asks for more.
   */
  private noteAppliedDate(date: number) {
    this.heldDate = Math.max(this.heldDate, date)
    return this.storeHeldDate().catch((error: unknown) => this.log.warn("sync.date.not_stored", { error }))
  }

  /**
   * The next start asks what changed since the stored date, and that is all
   * that leads it to a chat that is behind: which one it is, and how far, is
   * known in memory only. So the date waits until discovery has answered on
   * this connection and no bucket is being read, retried or stalled.
   */
  private async storeHeldDate() {
    if (this.heldDate <= 0 || !this.discoveryAnswered || this.discoveryRound) return
    for (const work of this.workById.values()) if (isUnfinished(work)) return
    const date = this.heldDate
    this.heldDate = 0
    try {
      await this.advanceSyncDate(date)
    } catch (error) {
      this.heldDate = Math.max(this.heldDate, date)
      throw error
    }
  }

  private advanceSyncDate(date: number) {
    return this.writeSyncDate((stored) => Math.max(stored, date - syncSafetyGapSeconds))
  }

  private writeSyncDate(next: (stored: number) => number) {
    this.globalStateTask = this.globalStateTask.catch(() => undefined).then(async () => {
      const { lastSyncDate: stored } = await this.storage.getState()
      const lastSyncDate = next(stored)
      if (lastSyncDate === stored) return
      if (!(await this.storage.setState({ lastSyncDate }))) {
        throw new Error("Could not persist global sync date")
      }
    })
    return this.globalStateTask
  }

  private scheduleRetry(work: BucketWork, error: unknown) {
    if (work.retryTimer || !this.connected || this.stopped) return
    if (error instanceof SyncRepairUnavailable) {
      this.stall(work, "repair-unavailable", error)
      return
    }
    if (work.retryAttempt + 1 >= this.maxRetryAttempts) {
      this.stall(work, "retry-limit", error)
      return
    }
    const delay =
      this.retryDelaysMs[
        Math.min(work.retryAttempt, this.retryDelaysMs.length - 1)
      ] ?? 30_000
    work.retryAttempt += 1
    work.retryTimer = setTimeout(() => {
      work.retryTimer = undefined
      this.startWork(work)
    }, delay)
  }

  private stall(
    work: BucketWork,
    reason: SyncBucketStall["reason"],
    error: unknown,
  ) {
    const stall: SyncBucketStall = {
      bucketId: syncBucketId(work.key),
      key: work.key,
      reason,
      attempts: work.retryAttempt + 1,
      error,
    }
    work.stalled = stall
    this.reportStall(stall)
  }

  /** Log a recorded stall and tell the listener. */
  private reportStall(stall: SyncBucketStall) {
    this.log.error("sync.bucket.stalled", {
      bucketKind: stall.key.kind,
      reason: stall.reason,
      attempts: stall.attempts,
      error: stall.error,
    })
    try {
      this.onBucketStalled?.({ ...stall })
    } catch (listenerError) {
      this.log.error("sync.bucket.stalled_listener_failed", {
        error: listenerError,
      })
    }
  }

  private clearRetryTimers() {
    clearTimeout(this.discoveryRetry)
    this.discoveryRetry = undefined
    if (this.discoveryRound?.timer) {
      clearTimeout(this.discoveryRound.timer)
      this.discoveryRound.timer = undefined
    }
    for (const work of this.workById.values()) {
      if (work.retryTimer) clearTimeout(work.retryTimer)
      work.retryTimer = undefined
    }
  }

  private isCurrentConnection(generation: number) {
    return (
      this.connected &&
      !this.stopped &&
      generation === this.connectionGeneration
    )
  }
}
