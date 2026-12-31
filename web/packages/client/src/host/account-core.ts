/**
 * Everything one signed-in session owns: the replica (`Db` on the injected
 * store), the realtime client, an in-memory auth store, message identity,
 * chat windows. Created by `CoreHost` on `session start` and dropped on
 * sign-out or shutdown.
 */
import { Method, UploadKind } from "@inline-chat/protocol/core"
import type { ConnectionState, StorageState, SyncStall } from "@inline/core-protocol"
import type { ChatID, MessageID, SpaceID, UserID } from "@inline/ids"
import { Log } from "@inline/log"
import { AuthStore, type AuthSession } from "../auth"
import { Db, type DbResidentChangeBatch } from "../database"
import {
  DbObjectKind,
  messageKey,
  MessageSendingStatus,
  type Chat,
  type Message,
  type MessageKey,
  type PendingTransaction,
  type Space,
  type User,
} from "../database/models"
import { DbQueryPlanType } from "../database/types"
import type { InlinePersistenceStore } from "../database/persistence"
import { isInlineSqliteSchemaTooNew } from "../database/sqlite/schema"
import type { QueryAccount, RosterScope } from "../queries/compute"
import { CommittedView, VIEW_KINDS, type ReplicaView } from "../queries/view"
import { RealtimeClient, type RealtimeClientOptions } from "../realtime/realtime"
import { isRefused } from "../realtime/refused"
import type { SyncEngine } from "../realtime/sync"
import { logOutOnServer } from "../realtime/transactions/log-out-rpc"
import { changeRevision, wasPurgedSince } from "../realtime/updates/account-context"
import { chatBucketId, spaceBucketId } from "../realtime/updates/membership"
import {
  getChat,
  GetChatParticipantsTransaction,
  getChats,
  getMe,
  GetSpaceMembersTransaction,
  GetUserGroupsTransaction,
  getUserSettings,
} from "../realtime/transactions"
import { readFresh } from "../realtime/transactions/asked"
import { getDialogId } from "../realtime/transactions/mappers"
import { forgetUserSettings, readReactionNotifications, userSettingsNeeded } from "../realtime/updates/settings"
import {
  deleteHostRecord,
  hostRecordPayload,
  hostRecords,
  pendingHostWork,
  SEND_TX_RECORD,
} from "./durable"
import { runIntent, type IntentReport } from "./intents"
import { decodeSettingsRecord } from "./settings-intents"
import { keptWork, messagesOf } from "./waiting"
import { decodeParticipantRecord } from "./participants"
import { HostChatMedia } from "./chat-media"
import { HostRelatedThreads } from "./related-threads"
import { HostRemoteSearch } from "./remote-search"
import { HistoryPrefetch } from "./prefetch"
import type {
  AgentSettingsResource,
  AgentWork,
  WaitingFile,
  CachedMediaUsage,
  ChatAgentsResource,
  ComposeActionKind,
  ComposeActivity,
  NewReaction,
  CoreResource,
  MessageRow,
  QueryDescriptor,
  ResourceValue,
  TxId,
} from "@inline/core-protocol"
import {
  MediaCore,
  MediaError,
  type ByteStore,
  browserImagePreparer,
  type ImagePreparer,
  type MediaAsset,
  type MediaClock,
  type MediaFetch,
  type MediaRpcCall,
  type MediaSettings,
  withoutMetadata,
} from "../media"
import { AttachmentCoordinator, pendingMediaSends } from "./attachments"
import { defaultByteStore } from "./erase"
import { ComposeActivityStore } from "./compose"
import { HostMedia, nameForType } from "./media"
import { HostSearch } from "./search"
import { sendComposeAction } from "../realtime/transactions/send-compose-action"
import { getMessages } from "../realtime/transactions"
import { agentAccess, agentOffline, agentSessions, readUsers } from "./account-actions"
import { agentRequests } from "./agent-requests"
import { AgentSettingsStore } from "./agent-settings"
import { BotAccessStore } from "./bot-access"
import { AgentWorkStore } from "./agent-work"
import { SuggestionStore } from "./suggestions"
import { inputPeerForChat, type PeerContext } from "./peers"
import type { Transport } from "../realtime/transport/transport"
import { draftFor } from "./drafts"
import { MessageIdentity } from "./message-identity"
import { MovedThreads } from "./moved-threads"
import { NewMessageFeed } from "./new-messages"
import { NewReactionFeed } from "./new-reactions"
import { OverlayView, PendingOverlay } from "./overlay"
import { HostSyncEngine, stalledSync } from "./sync-health"
import { TrackedStore } from "./tracked-store"
import { ChatWindows } from "./windows"
import { hasErrorNamed } from "./errors"

/** Message rows changed in a chat with no open window before it is pruned (`countInactiveChatMessages`). */
const INACTIVE_CHAT_PRUNE_AFTER = 100
/** Rows a pruned chat keeps besides its last message, pins, local sends and pending reactions. */
const INACTIVE_CHAT_KEEP = 50
/** Tries of the chat catalog on one connection before the first load counts as failed. */
const MAX_CATALOG_ATTEMPTS = 4
/** Missing messages asked for in one `GET_MESSAGES`. */
const MESSAGES_PER_REQUEST = 50

/** The account's storage, opened by whoever knows the platform (worker, Node test). */
export type HostStorage = {
  store: InlinePersistenceStore
  /** `memory` when nothing survives a reload (no OPFS). */
  kind: "persistent" | "memory"
  /** Delete the replica. Called after the store is closed, on sign-out and revocation. */
  erase(): Promise<void>
}

export type HostRealtimeOptions = Pick<
  RealtimeClientOptions,
  "url" | "buildNumber" | "layer" | "sync" | "connection" | "logLevel"
>

/** The replica was written by a newer schema (invariant 9). */
export class OutdatedReplicaError extends Error {
  constructor(options?: ErrorOptions) {
    super("Inline replica was written by a newer build", options)
    this.name = "OutdatedReplicaError"
  }
}


/**
 * How long a hidden app keeps its connection where a push stands in for it (iPhone, iPad). The system stops the app
 * within seconds and says nothing; the server sends no push while it takes the app for connected.
 */
export const HIDDEN_WITH_PUSH_MS = 1_000

export type BrowserFacts = { online: boolean; visible: boolean; pushWhenHidden: boolean }

/**
 * The account's media core. Defaults: an OPFS byte store where the platform
 * has one, else memory; `globalThis.fetch`; RPCs over the realtime socket;
 * photos prepared where the platform can draw, else sent as they are but for
 * what `withoutMetadata` takes out.
 */
export type HostMediaConfig = {
  /** Byte store for an account (all of it lives under `accounts/<accountKey>/media/`). */
  store?: (userId: UserID) => ByteStore
  /** Path-safe key of the account's media directory. Default `u<userId>`. */
  accountKey?: (userId: UserID) => string
  fetch?: MediaFetch
  /** Replaces the realtime socket for media RPCs (tests). */
  rpc?: MediaRpcCall
  imagePreparer?: ImagePreparer
  clock?: MediaClock
  /** The web has no synced media settings yet: auto-download limits and cache budget. */
  settings?: MediaSettings
}


export type AccountCoreOptions = {
  session: AuthSession
  storage: HostStorage
  transport?: Transport
  realtime?: HostRealtimeOptions
  logger: Log
  pageSize: number
  facts: BrowserFacts
  onChanges: (batch: DbResidentChangeBatch) => void
  onWindowChange: (chatId: ChatID) => void
  /** Connection or storage state changed. */
  onState: () => void
  /** The server revoked the session. */
  onRevoked: () => void
  /** Work an earlier session kept goes on here (`waiting.ts`): where its results go. */
  onResume: (tx: TxId) => IntentReport
  /**
   * Something queries read changed outside the replica's commits: an
   * intent overlay on these messages, or a notification feed.
   */
  onDisplayChange?: (change: { messageKeys?: readonly string[]; feed?: boolean }) => void
  /** How long after the first ready publish the search backfill starts. Default 1000 ms. */
  searchStartDelayMs?: number
  /** See `CoreHostOptions.sessionCatalog`. Default true. */
  sessionCatalog?: boolean
  /** `false`: no media core (no media queries, no attachments). */
  media?: HostMediaConfig | false
  /** The state behind a handled subscription (media, search) changed. */
  onHandleChange?: (handle: number) => void
  /** Incoming compose activity changed in this chat. */
  onComposeChange?: (chatId: ChatID) => void
  /** What an agent does in this chat changed. */
  onAgentWorkChange?: (chatId: ChatID) => void
  /** One agent's settings in a chat changed, or, without an agent, which agents it has. */
  onAgentSettingsChange?: (chatId: ChatID, botUserId?: UserID) => void
  /** The files that wait in composers changed (`waitingFiles`). */
  onWaitingFiles?: () => void
  /** A chat's suggested message changed. */
  onSuggestionChange?: (chatId: ChatID) => void
  /** A roster fetch started or ended (`chatParticipants`, `spaceMembers`, `userGroups`). */
  onRosterChange?: (scope: RosterScope, id: string) => void
  /** Milliseconds since the epoch. */
  now?: () => number
  track: <T>(task: Promise<T>) => Promise<T>
}

export class AccountCore implements QueryAccount {
  readonly userId: UserID
  readonly identity = new MessageIdentity()
  /** Committed state, fed only by the resident-change stream. */
  readonly committed = new CommittedView()
  /** Display overlays of intents that are not replay-safe (edit, delete). */
  readonly overlay = new PendingOverlay()
  /** What queries read: the committed state with the overlays applied. */
  readonly view: ReplicaView
  /** Incoming messages that arrived live (the `newMessages` query). */
  readonly feed: NewMessageFeed
  readonly reactions: NewReactionFeed
  /** The sync engine when the host built it (absent with `sync: false` or an injected engine). */
  readonly hostSync: HostSyncEngine | undefined
  readonly store: TrackedStore
  readonly db: Db
  readonly auth: AuthStore
  readonly realtime: RealtimeClient
  /** Reply threads made here that are other ones on the server. */
  readonly threads: MovedThreads
  readonly windows: ChatWindows
  private readonly prefetch: HistoryPrefetch
  readonly storage: HostStorage
  /** Media: the core, what subscriptions show, and attachment sends. Set once started. */
  media: HostMedia | undefined
  sends: AttachmentCoordinator | undefined
  readonly compose: ComposeActivityStore
  readonly agentWork: AgentWorkStore
  readonly agentSettings: AgentSettingsStore
  readonly botAccess: BotAccessStore
  readonly suggestions: SuggestionStore
  /** Local message search, once the replica is open (absent on a memory store). */
  search: HostSearch | undefined
  /** `chatMedia` subscriptions' server pages. */
  readonly chatMedia: HostChatMedia
  /** `relatedThreads` subscriptions' server pages. */
  readonly relatedThreads: HostRelatedThreads
  /** Server search subscriptions (`searchServerMessages`, `searchUsers`, `searchAllMessages`). */
  readonly remoteSearch: HostRemoteSearch
  /** The UI's transaction IDs of `sendText`s in the outbox, by client key (`MessageRow.tx`). */
  private readonly sendTxs = new Map<string, { tx: TxId; recordId: string }>()
  private storageFull = false
  private stopping = false
  /** Signing out: a token cleared by the server's logout is not a revocation. */
  private leaving = false
  private readonly detach: Array<() => void> = []
  private readonly watchers = new Set<() => boolean>()
  /** Lists of people and groups asked for in this session, by `${scope}:${id}` (`wantRoster`). */
  private readonly rosters = new Map<string, { state: "loading" | "whole" | "partial" | "failed" }>()

  private constructor(private readonly options: AccountCoreOptions) {
    this.userId = options.session.userId
    this.storage = options.storage
    this.view = new OverlayView(this.committed, this.overlay)
    const now = options.now ?? Date.now
    this.feed = new NewMessageFeed({
      userId: this.userId,
      now,
      onChange: () => options.onDisplayChange?.({ feed: true }),
    })
    this.store = new TrackedStore(options.storage.store, (error) => {
      const full = error != null && hasErrorNamed(error, "QuotaExceededError")
      // Any successful write shows space is available again.
      if (full !== this.storageFull && (full || error == null)) {
        this.storageFull = full
        options.onState()
      }
    }, async () => ((await this.mediaCore?.cache.makeRoom()) ?? 0) > 0)
    this.db = new Db({
      persistenceStore: this.store,
      autoHydrate: false,
      logger: options.logger.withScope("Database"),
    })
    this.reactions = new NewReactionFeed({
      userId: this.userId,
      now,
      message: (key) => this.db.get(this.db.ref(DbObjectKind.Message, key)),
      hydrate: (keys) => options.track(this.db.hydrateObjects(DbObjectKind.Message, keys)),
      onChange: () => options.onDisplayChange?.({ feed: true }),
    })
    this.auth = new AuthStore({ persistence: "memory" })
    this.threads = new MovedThreads(this.db, now)
    const injectedSync = options.realtime?.sync
    this.hostSync =
      injectedSync === undefined
        ? new HostSyncEngine({
            db: this.db,
            client: () => this.realtime.client,
            logger: options.logger.withScope("Sync"),
            onDelivered: (updates) => {
              this.feed.noteDelivered(updates)
              this.reactions.noteDelivered(updates)
              this.compose.observe(updates)
              this.agentWork.observe(updates)
              this.agentSettings.observe(updates)
              this.botAccess.observe(updates)
              this.suggestions.observe(updates)
            },
            onStallsChanged: () => {
              options.onState()
              this.prefetchHistory()
            },
            onAccountRepaired: () => this.windows.proveAgain(),
          })
        : undefined
    this.realtime = new RealtimeClient({
      ...options.realtime,
      // A hidden tab keeps its socket: notifications and unread counts need
      // live updates (Telegram Web keeps its connection while hidden too),
      // unless a push stands in (`HIDDEN_WITH_PUSH_MS`). Returning still probes the socket.
      connection: { backgroundGraceMs: Number.POSITIVE_INFINITY, ...options.realtime?.connection },
      ...(this.hostSync ? { sync: this.hostSync } : {}),
      auth: this.auth,
      db: this.db,
      logger: options.logger.withScope("Realtime"),
      pendingSends: () => pendingMediaSends(this.db),
      pendingWork: () => pendingHostWork(this.db, (payload) => decodeSettingsRecord(payload) ?? decodeParticipantRecord(payload)),
      onRestored: () => this.resumeKeptWork(),
      threads: this.threads,
      ...(options.transport ? { transport: options.transport } : {}),
    })
    const online = () => this.realtime.connectionState === "connected"
    const peers: PeerContext = {
      userId: this.userId,
      chatForUser: (userId) =>
        this.committed.all(DbObjectKind.Dialog).find((dialog) => dialog.peerUserId === userId)?.chatId ??
        this.committed.all(DbObjectKind.Chat).find((chat) => chat.peerUserId === userId)?.id,
    }
    this.compose = new ComposeActivityStore({
      ...peers,
      now,
      send: (chatId, action) =>
        this.realtime.execute(
          sendComposeAction({ peerId: inputPeerForChat(this.db, chatId), ...(action != null ? { action } : {}) }),
        ),
      onChange: (chatId) => options.onComposeChange?.(chatId),
    })
    this.agentWork = new AgentWorkStore({
      ...peers,
      online,
      ask: (chatId) => options.track(agentSessions(this.realtime, this.db, chatId)),
      askOffline: (botUserId) => options.track(agentOffline(this.realtime, botUserId)),
      onChange: (chatId) => options.onAgentWorkChange?.(chatId),
      onEnd: (chatId, botUserId) => this.agentSettings.turnEnded(chatId, botUserId),
    })
    const { db } = this
    const save = (change: () => void) => {
      // What is shown is in memory; a save that comes too late is made again the next time.
      void options.track(db.commit(change)).catch(() => undefined)
    }
    this.agentSettings = new AgentSettingsStore({
      ...peers,
      online,
      now,
      requests: agentRequests(this.realtime, db),
      place: (chatId) => {
        const chat = db.get(db.ref(DbObjectKind.Chat, chatId))
        return { parent: chat?.parentChatId, space: chat?.spaceId }
      },
      thread: (chatId) => db.get(db.ref(DbObjectKind.Chat, chatId))?.agent,
      savedChat: (chatId) => db.get(db.ref(DbObjectKind.Chat, chatId))?.agentState,
      savedAgent: (botUserId) => db.get(db.ref(DbObjectKind.User, botUserId))?.agentState,
      saveChat: (chatId, agentState) =>
        save(() => {
          const chat = db.get(db.ref(DbObjectKind.Chat, chatId))
          if (chat && JSON.stringify(chat.agentState) !== JSON.stringify(agentState)) db.replace({ ...chat, agentState })
        }),
      saveAgent: (botUserId, agentState) =>
        save(() => {
          const user = db.get(db.ref(DbObjectKind.User, botUserId))
          if (user && JSON.stringify(user.agentState) !== JSON.stringify(agentState)) db.replace({ ...user, agentState })
        }),
      onChange: (chatId, botUserId) => options.onAgentSettingsChange?.(chatId, botUserId),
    })
    this.botAccess = new BotAccessStore({
      online,
      ask: (botUserIds) => options.track(agentAccess(this.realtime, botUserIds)),
      onAnswer: (botUserId, noAccess) => this.storeBotAccess(botUserId, noAccess),
    })
    this.suggestions = new SuggestionStore({
      ...peers,
      lastMessage: (chatId) => this.db.get(this.db.ref(DbObjectKind.Chat, chatId))?.lastMsgId,
      onChange: (chatId) => options.onSuggestionChange?.(chatId),
    })
    this.chatMedia = new HostChatMedia({
      db: this.db,
      realtime: this.realtime,
      online,
      onChange: (handle) => options.onHandleChange?.(handle),
      track: options.track,
      log: options.logger.withScope("ChatMedia"),
    })
    this.relatedThreads = new HostRelatedThreads({
      db: this.db,
      realtime: this.realtime,
      online,
      lastMessages: (chatIds) => this.fetchLastMessages(chatIds),
      onChange: (handle) => options.onHandleChange?.(handle),
      track: options.track,
      log: options.logger.withScope("RelatedThreads"),
    })
    this.remoteSearch = new HostRemoteSearch({
      db: this.db,
      view: this.committed,
      realtime: this.realtime,
      userId: this.userId,
      online,
      onChange: (handle) => options.onHandleChange?.(handle),
      track: options.track,
      log: options.logger.withScope("RemoteSearch"),
    })
    this.windows = new ChatWindows({
      db: this.db,
      realtime: this.realtime,
      pageSize: options.pageSize,
      logger: options.logger.withScope("Windows"),
      offline: () => !this.realtime.connection.constraints.networkAvailable,
      instead: (chatId) => this.threads.instead(chatId),
      onChange: options.onWindowChange,
      readChat: (chatId) => this.readChat(chatId),
      track: options.track,
    })
    this.prefetch = new HistoryPrefetch({
      db: this.db,
      view: this.committed,
      realtime: this.realtime,
      pageSize: options.pageSize,
      onError: (error) => options.logger.debug("history.prefetch.failed", { error }),
    })
  }

  /** Open storage, hydrate, start realtime. Throws `OutdatedReplicaError` for a newer replica. */
  static async open(options: AccountCoreOptions): Promise<AccountCore> {
    const core = new AccountCore(options)
    try {
      await core.start()
      return core
    } catch (error) {
      await core.stop().catch(() => undefined)
      throw error
    }
  }

  private async start() {
    const { db, realtime, options } = this
    this.detach.push(
      db.subscribeToResidentChanges((batch) => {
        const inserted = this.feed.insertedCandidates(batch, this.committed)
        this.committed.apply(batch)
        this.identity.observe(batch)
        // A send left the outbox (landed, cancelled): its transaction ID record goes too.
        if (
          this.sendTxs.size > 0 &&
          batch.changes.some((change) => change.kind === DbObjectKind.PendingTransaction && change.object == null)
        ) {
          void options.track(this.forgetSendTxs())
        }
        this.runWatchers()
        this.countInactiveChatMessages(batch)
        options.onChanges(batch)
        this.feed.admit(inserted, this.committed)
        this.suggestions.landed(batch)
        this.wantDirectChats(batch, inserted)
        this.wantRejoinedSpaces(batch)
        if (this.media) {
          const messages = new Set<string>()
          for (const change of batch.changes) {
            if (change.kind === DbObjectKind.Message) messages.add(String(change.id))
          }
          if (messages.size > 0) this.media.messagesChanged(messages)
          const went = batch.changes.flatMap(({ kind, id, object }) => (kind === DbObjectKind.Chat && object == null ? [String(id)] : []))
          if (went.length > 0 && this.sends) void options.track(this.sends.chatsWent(new Set(went)))
        }
      }),
    )
    this.committed.load(db.residentSnapshot(VIEW_KINDS))
    try {
      await db.openPersistence()
    } catch (error) {
      if (isInlineSqliteSchemaTooNew(error)) throw new OutdatedReplicaError({ cause: error })
      throw error
    }
    await db.hydrate()
    this.startedEmpty =
      options.sessionCatalog !== false && this.committed.all(DbObjectKind.Dialog).length === 0
    this.search = new HostSearch({
      db,
      view: this.committed,
      userId: this.userId,
      onChange: (handle) => options.onHandleChange?.(handle),
      onStatus: () => options.onState(),
      startDelayMs: options.searchStartDelayMs ?? 1_000,
      log: options.logger.withScope("Search"),
    })
    if (!this.search.engine) this.search = undefined
    await db.hydrateKinds([DbObjectKind.MessageDraft])
    await this.hydrateLastMessages()
    await this.openMedia()

    this.detach.push(
      realtime.onConnectionState((state) => {
        if (state === "connected") {
          this.catalogAttempts = 0
          this.ensureCatalog()
          this.windows.reconnected()
          this.agentWork.reconnected()
          this.agentSettings.reconnected()
          this.botAccess.reconnected()
          this.drainWaitingFetches()
          this.settingsFailures = 0
          this.readSettings()
          // A new account's name may still be on its way (see followPendingSetup).
          if (this.catalogState === "done") this.followPendingSetup()
        }
        if (state !== "connected") this.prefetch.reset()
        this.media?.setOnline(state === "connected")
        this.chatMedia.setOnline(state === "connected")
        this.relatedThreads.setOnline(state === "connected")
        if (state !== "connected") this.compose.clearIncoming()
        if (state !== "connected") forgetUserSettings(db)
        options.onState()
      }),
    )
    this.detach.push(
      this.auth.subscribe((state) => {
        if (state.token == null && !this.stopping && !this.leaving) options.onRevoked()
      }),
    )
    // Browser facts that arrived before the session started.
    if (!options.facts.online) await realtime.connection.setNetworkAvailable(false)
    if (options.facts.pushWhenHidden) await realtime.connection.setBackgroundGrace(HIDDEN_WITH_PUSH_MS)
    if (!options.facts.visible) await realtime.connection.setAppActive(false)
    await realtime.startSession(options.session)
    this.readSettings()
    await this.sends?.resume()
    // The outbox is restored: keep the transaction IDs of sends still in it.
    for (const record of hostRecords(db)) {
      const payload = hostRecordPayload(record)
      const context = payload?.context as { clientKey?: unknown } | undefined
      if (payload?.kind !== SEND_TX_RECORD || typeof payload.tx !== "string" || typeof context?.clientKey !== "string") {
        continue
      }
      this.sendTxs.set(context.clientKey, { tx: payload.tx, recordId: record.id })
    }
    await this.forgetSendTxs()
  }

  /** What was done without a connection and never went out is run again, and shows. */
  private async resumeKeptWork() {
    const work = keptWork(this.db)
    if (work.length === 0) return
    const { onResume, now = Date.now, logger } = this.options
    await this.db.hydrateObjects(DbObjectKind.Message, [...new Set(work.flatMap(messagesOf))])
    await Promise.all(
      work.map((kept) => {
        const { tx, intent } = kept
        const report = onResume(tx)
        return new Promise<void>((resolve) => {
          runIntent({
            account: this,
            tx,
            intent,
            kept,
            now: now(),
            report: (result) => {
              report(result)
              resolve()
            },
          }).catch((error: unknown) => {
            logger.error("intent.resume.failed", { error })
            report({ tx, status: "rejected", reason: "invalid" })
            resolve()
          })
        })
      }),
    )
  }

  /** Whether an intent waits for the connection on the disk: it outlives this core. */
  isKept(tx: TxId): boolean {
    return keptWork(this.db).some((kept) => kept.tx === tx)
  }

  /** A `sendText`'s transaction ID committed with its outbox entry. */
  rememberSendTx(clientKey: string, tx: TxId, recordId: string) {
    this.sendTxs.set(clientKey, { tx, recordId })
  }

  /**
   * Drop the transaction ID records of sends no longer in the outbox (landed,
   * cancelled). One commit; nothing to do when every record still names one.
   */
  async forgetSendTxs() {
    if (this.sendTxs.size === 0 || this.stopping) return
    const live = new Set<string>()
    for (const record of this.db.queryCollection<DbObjectKind.PendingTransaction, PendingTransaction, DbQueryPlanType.Objects>(
      DbQueryPlanType.Objects,
      DbObjectKind.PendingTransaction,
      (candidate) => candidate.type === "send_message",
    )) {
      const randomId = (record.context as { randomId?: unknown } | undefined)?.randomId
      if (typeof randomId === "bigint") live.add(randomId.toString())
    }
    const gone = Array.from(this.sendTxs).filter(([clientKey]) => !live.has(clientKey))
    if (gone.length === 0) return
    for (const [clientKey] of gone) this.sendTxs.delete(clientKey)
    try {
      await this.db.commit(() => {
        for (const [, entry] of gone) deleteHostRecord(this.db, entry.recordId)
      })
    } catch (error) {
      // A stale record only names a transaction; the next sweep retries.
      this.options.logger.warn("sendTx.forget.failed", { error })
    }
  }

  /** `MessageRow.tx`: the UI's transaction ID of a send from this device still in the outbox. */
  sendTx(message: Message): TxId | undefined {
    if (message.randomId == null || message.status === MessageSendingStatus.Sent) return undefined
    const clientKey = message.randomId.toString()
    return this.sendTxs.get(clientKey)?.tx ?? this.sends?.txFor(clientKey)
  }

  /** A `chatMedia` subscription's server pages and paging state. */
  chatMediaState(handle: number) {
    return this.chatMedia.state(handle)
  }

  /** A `relatedThreads` subscription's server pages and paging state. */
  relatedThreadsState(handle: number) {
    return this.relatedThreads.state(handle)
  }

  /**
   * Open a subscription the host answers itself (other than media and local
   * search). Resolves when its first result can be published (`chatMedia`:
   * after the device's first matches are read from disk).
   */
  openHandled(handle: number, query: QueryDescriptor): Promise<void> {
    if (query.kind === "chatMedia") return this.chatMedia.open(handle, query)
    if (query.kind === "relatedThreads") this.relatedThreads.open(handle, query)
    if (query.kind === "searchServerMessages" || query.kind === "searchUsers" || query.kind === "searchAllMessages") {
      this.remoteSearch.open(handle, query)
    }
    return Promise.resolve()
  }

  closeHandled(handle: number) {
    this.chatMedia.close(handle)
    this.relatedThreads.close(handle)
    this.remoteSearch.close(handle)
  }

  private async openMedia() {
    const config = this.options.media
    if (config === false) return
    const store = config?.store?.(this.userId) ?? defaultByteStore()
    const rpc: MediaRpcCall =
      config?.rpc ??
      ((method, input, signal) =>
        new Promise((resolve, reject) => {
          if (signal?.aborted) {
            reject(signal.reason ?? new MediaError("canceled", "aborted"))
            return
          }
          // The media core bounds every call itself; an abort settles it and
          // a late reply is dropped.
          const onAbort = () => reject(signal?.reason ?? new MediaError("canceled", "aborted"))
          signal?.addEventListener("abort", onAbort, { once: true })
          this.realtime.client.callRpc(method, input, { timeoutMs: 0 }).then(
            (value) => {
              signal?.removeEventListener("abort", onAbort)
              resolve(value)
            },
            (error: unknown) => {
              signal?.removeEventListener("abort", onAbort)
              reject(error)
            },
          )
        }))
    const imagePreparer = config?.imagePreparer ?? (typeof OffscreenCanvas === "function" ? browserImagePreparer : undefined)
    const core = await MediaCore.open({
      accountKey: config?.accountKey?.(this.userId) ?? `u${this.userId}`,
      rpc,
      fetch: config?.fetch ?? ((input, init) => globalThis.fetch(input, init)),
      store,
      ...(config?.clock ? { clock: config.clock } : {}),
      ...(config?.settings ? { settings: config.settings } : {}),
      ...(imagePreparer ? { imagePreparer } : {}),
      refreshUrl: (asset, stale) => this.refreshMediaUrl(asset, stale),
      log: this.options.logger.withScope("Media"),
    })
    core.setOnline(false)
    this.mediaCore = core
    this.sends = new AttachmentCoordinator({
      db: this.db,
      auth: this.auth,
      realtime: this.realtime,
      identity: this.identity,
      threads: this.threads,
      media: core,
      store: core.store,
      userId: this.userId,
      ...(imagePreparer ? { imagePreparer } : {}),
      now: this.options.now ?? Date.now,
      onChange: (attachmentId) => this.media?.attachmentChanged(attachmentId),
      onWaiting: () => this.options.onWaitingFiles?.(),
      onSending: () => this.options.onState(),
      track: this.options.track,
      log: this.options.logger.withScope("Attachments"),
    })
    this.media = new HostMedia({
      media: core,
      view: this.committed,
      attachment: (id) => this.sends?.attachment(id),
      want: (keys) => this.wantMessages(keys as MessageKey[]),
      refreshUrl: (asset, stale) => this.refreshMediaUrl(asset, stale),
      now: this.options.now ?? Date.now,
      onChange: (handle) => this.options.onHandleChange?.(handle),
      log: this.options.logger.withScope("HostMedia"),
    })
  }

  /**
   * A signed media URL was rejected (expired): fetch the message again
   * (`GET_MESSAGES`), which commits its fresh URLs into the replica (so rows
   * carry them from then on), and hand the downloader the new one.
   */
  private async refreshMediaUrl(
    asset: MediaAsset,
    stale: string,
  ): Promise<string | undefined> {
    const location = asset.message
    if (!location || this.stopping) return undefined
    const chatId = String(location.chatId) as ChatID
    try {
      await this.realtime.execute(
        getMessages({
          peerId: inputPeerForChat(this.db, chatId),
          messageIds: [String(location.messageId) as MessageID],
        }),
      )
    } catch (error) {
      this.options.logger.warn("media.url.refresh.failed", { error })
      return undefined
    }
    return this.media?.freshUrl(asset, stale, this.committed)
  }

  /** The resource of a handled subscription (media, search). */
  handleResource(handle: number): ResourceValue | undefined {
    return this.media?.resource(handle) ?? this.search?.resource(handle) ?? this.remoteSearch.resource(handle)
  }

  reactionNotifications(): boolean | undefined {
    return readReactionNotifications(this.db)
  }

  agentWorkIn(chatId: ChatID): readonly AgentWork[] {
    this.agentWork.want(chatId)
    return this.agentWork.work(chatId)
  }

  agentSettingsIn(chatId: ChatID, botUserId: UserID): AgentSettingsResource {
    this.agentSettings.want(chatId, botUserId)
    return this.agentSettings.settings(chatId, botUserId)
  }

  chatAgentsIn(chatId: ChatID): ChatAgentsResource {
    this.agentSettings.wantAgents(chatId)
    return this.agentSettings.chatAgents(chatId)
  }

  private readonly ownersRead = new Set<UserID>()

  wantBotAccess(bot: User) {
    this.botAccess.want(bot.id)
    const ownerUserId = bot.noAccess?.ownerUserId
    if (!ownerUserId || this.ownersRead.has(ownerUserId) || this.db.get(this.db.ref(DbObjectKind.User, ownerUserId))) return
    if (this.stopping || this.realtime.connectionState !== "connected") return
    this.ownersRead.add(ownerUserId)
    // Without the name the chat still says that the bot is not shared.
    void this.options.track(readUsers(this.realtime, [ownerUserId])).catch(() => undefined)
  }

  /** A chat with this bot opens: ask again. */
  reopenBotChat(chatId: ChatID) {
    const peerUserId = this.db.get(this.db.ref(DbObjectKind.Chat, chatId))?.peerUserId
    if (peerUserId) this.botAccess.reopen(peerUserId)
  }

  private storeBotAccess(botUserId: UserID, noAccess: User["noAccess"]) {
    const bot = this.db.get(this.db.ref(DbObjectKind.User, botUserId))
    if (!bot || (bot.noAccess?.ownerUserId === noAccess?.ownerUserId && bot.noAccess?.deleted === noAccess?.deleted && !bot.noAccess === !noAccess)) return
    const { noAccess: _before, ...rest } = bot
    this.db.replace({ ...rest, ...(noAccess ? { noAccess } : {}) })
  }

  suggestionIn(chatId: ChatID): string | undefined {
    return this.suggestions.text(chatId)
  }

  waitingFiles(): WaitingFile[] | undefined {
    return this.sends?.waiting()
  }

  dismissSuggestion(chatId: ChatID) {
    this.suggestions.dismiss(chatId)
  }

  composeActivities(chatId?: ChatID): readonly ComposeActivity[] {
    return this.compose.activities(chatId)
  }

  setComposeAction(chatId: ChatID, action: ComposeActionKind | null) {
    this.compose.set(chatId, action)
  }

  localUpload(message: Message): MessageRow["upload"] {
    return this.sends?.localUpload(message)
  }

  /** What a list of people says about its fetch. */
  roster(scope: RosterScope, id: string) {
    const state = this.rosters.get(`${scope}:${id}`)?.state
    if (state) return { loading: state === "loading", failed: state === "failed" }
    // Not asked for: the list is whole, or its chat is not here (it may be on its way).
    const loading = scope === "chat" && this.chatReads.get(id as ChatID)?.waiting === true
    return { loading, failed: !loading && this.rosterComplete(scope, id) == null }
  }

  /** Whether the replica holds the whole list; undefined without its chat or space. */
  private rosterComplete(scope: RosterScope, id: string): boolean | undefined {
    const row =
      scope === "chat"
        ? this.committed.get(DbObjectKind.Chat, id)
        : this.committed.get(DbObjectKind.Space, id)
    if (!row) return undefined
    if (row.kind === DbObjectKind.Chat) return row.participantRosterComplete === true
    return (scope === "groups" ? row.groupsKnown : row.memberRosterComplete) === true
  }

  /**
   * A chat's participants or a space's members are listed: fetch them when
   * the replica does not hold the whole list. It asks once, and again when
   * the list was whole and no longer is: the account lost the chat and has it
   * back, somebody the device does not know joined, a change was refused.
   * What the server did not give is asked for on the next connection.
   *
   * A space's groups are asked for whatever the replica holds: no update
   * says that they changed.
   */
  wantRoster(scope: RosterScope, id: string) {
    if (this.stopping) return
    const key = `${scope}:${id}`
    const complete = this.rosterComplete(scope, id)
    // There is nothing to keep a list with: the query asks again once there is.
    if (complete == null) return void this.rosters.delete(key)
    const known = this.rosters.get(key)
    if (known?.state === "loading") return
    if (scope === "groups") {
      if (known) return
    } else {
      if (complete) return void this.rosters.set(key, { state: "whole" })
      if (known && known.state !== "whole") return
    }
    const read: { state: "loading" | "whole" | "partial" | "failed" } = { state: "loading" }
    this.rosters.set(key, read)
    void this.options.track(
      readFresh(
        (last) =>
          scope === "chat"
            ? new GetChatParticipantsTransaction({ chatId: id as ChatID }, last)
            : scope === "space"
              ? new GetSpaceMembersTransaction({ spaceId: id as SpaceID }, last)
              : new GetUserGroupsTransaction({ spaceId: id as SpaceID }, last),
        (transaction) => this.realtime.execute(transaction),
      ).then(
        () => {
          read.state = this.rosterComplete(scope, id) ? "whole" : "partial"
          this.options.onRosterChange?.(scope, id)
        },
        (error: unknown) => {
          read.state = "failed"
          if (!isRefused(error)) this.options.logger.warn("roster.fetch.failed", { scope, error })
          this.options.onRosterChange?.(scope, id)
        },
      ),
    )
  }

  /** Forget that a list could not be had, or may be old by now (groups), so that whoever lists it asks again. */
  retryRoster(scope: RosterScope, id: string) {
    const key = `${scope}:${id}`
    const state = this.rosters.get(key)?.state
    if (state !== "failed" && state !== "partial" && !(scope === "groups" && state === "whole")) return
    this.rosters.delete(key)
    this.options.onRosterChange?.(scope, id)
  }

  /** Once caught up and with the chat list here (the host syncs and fetches its own catalog). */
  private prefetchHistory() {
    if (this.stopping || this.catalogState !== "done" || !this.hostSync || this.hostSync.catchingUp) return
    void this.options.track(this.prefetch.run())
  }

  private catalogState: "idle" | "loading" | "done" = "idle"
  /** The replica held no chats when this session started. */
  private startedEmpty = false
  private catalogAttempts = 0
  /** The changes there were when the catalog was last asked for (`changeRevision`). */
  private catalogAsked = 0

  /**
   * The chat catalog (`getChats`) once per session after the first
   * connection, as the Mac app does at launch (`AppDependencies`'s initial
   * `GetChatsTransaction`). The update log alone rebuilds chats and dialogs
   * but not each chat's last message, which the sidebar previews need.
   */
  ensureCatalog() {
    if (this.catalogState !== "idle" || this.stopping || this.options.sessionCatalog === false) return
    this.catalogState = "loading"
    this.catalogAttempts += 1
    this.catalogAsked = changeRevision(this.db)
    void this.options.track(
      Promise.all([this.realtime.execute(getChats({ fill: true })), this.realtime.execute(getMe())]).then(
        () => {
          this.catalogState = "done"
          this.options.onState()
          this.prefetchHistory()
          this.followPendingSetup()
          if (this.catalogRefreshQueued) {
            this.catalogRefreshQueued = false
            this.refreshCatalog()
          }
        },
        (error: unknown) => {
          this.catalogState = "idle"
          this.options.logger.warn("catalog.fetch.failed", { error, attempt: this.catalogAttempts })
          if (this.stopping) return
          if (this.catalogAttempts < MAX_CATALOG_ATTEMPTS) {
            setTimeout(() => this.ensureCatalog(), 1_000 * 2 ** this.catalogAttempts)
          } else this.options.onState()
        },
      ),
    )
  }

  #setupTimer: ReturnType<typeof setTimeout> | undefined
  #setupChecks = 0

  /**
   * A new account starts its session while its profile form is still on
   * screen (the sign-in hold), so the first `getMe` predates the name. While
   * the account is pending setup, read it again every few seconds (at most a
   * few minutes) until the saved profile arrives.
   */
  private followPendingSetup() {
    if (this.#setupTimer !== undefined || this.stopping) return
    const me = this.committed.get(DbObjectKind.User, this.userId)
    if (!me?.pendingSetup || this.#setupChecks >= 60) return
    this.#setupChecks += 1
    this.#setupTimer = setTimeout(() => {
      this.#setupTimer = undefined
      // Offline: the connection handler starts it again.
      if (this.stopping || this.realtime.connectionState !== "connected") return
      void this.options.track(
        this.realtime.execute(getMe()).then(
          () => this.followPendingSetup(),
          () => this.followPendingSetup(),
        ),
      )
    }, 3_000)
  }

  /** Fetch the catalog again now (a space was joined, made or left). */
  refreshCatalog() {
    if (this.catalogState === "loading") {
      this.catalogRefreshQueued = true
      return
    }
    this.catalogState = "idle"
    this.catalogAttempts = 0
    this.ensureCatalog()
  }

  private catalogRefreshQueued = false

  private settingsWanted = false
  private settingsReading = false
  private settingsFailures = 0

  /**
   * The account's settings are shown: read them once per session, when the
   * replica has none or lacks what it does not store
   * (`readReactionNotifications`). Until that works it is tried again, a few
   * times and on each connection.
   */
  ensureSettings() {
    this.settingsWanted = true
    this.readSettings()
  }

  /** Also for a change that waits for the settings beside it (`userSettingsNeeded`). */
  readSettings() {
    if (this.settingsReading || this.stopping) return
    const here = this.committed.get(DbObjectKind.UserSettings, "0") !== undefined && this.reactionNotifications() !== undefined
    if (!userSettingsNeeded(this.db) && (!this.settingsWanted || here)) return
    this.settingsReading = true
    void this.options.track(
      this.realtime.execute(getUserSettings()).then(
        () => {
          this.settingsReading = false
          this.settingsFailures = 0
        },
        (error: unknown) => {
          this.settingsReading = false
          this.settingsFailures += 1
          this.options.logger.warn("settings.fetch.failed", { error })
          if (this.settingsFailures < MAX_CATALOG_ATTEMPTS) setTimeout(() => this.readSettings(), 1_000 * 2 ** this.settingsFailures)
        },
      ),
    )
  }

  /**
   * Make each chat's last message resident, so the sidebar's first result
   * carries its previews. One indexed read; a missing row is left out.
   */
  async hydrateLastMessages(chatIds?: readonly ChatID[]) {
    const keys: MessageKey[] = []
    const chats: Chat[] = chatIds
      ? chatIds.flatMap((id) => {
          const chat = this.db.get(this.db.ref(DbObjectKind.Chat, id))
          return chat ? [chat] : []
        })
      : this.db.queryCollection<DbObjectKind.Chat, Chat, DbQueryPlanType.Objects>(
          DbQueryPlanType.Objects,
          DbObjectKind.Chat,
          () => true,
        )
    for (const chat of chats) {
      if (chat.lastMsgId == null) continue
      const key = messageKey(chat.id, chat.lastMsgId)
      if (this.db.get(this.db.ref(DbObjectKind.Message, key)) == null) keys.push(key)
    }
    if (keys.length > 0) await this.db.hydrateObjects(DbObjectKind.Message, keys)
  }

  /** Message rows changed per chat with no open window since its last prune. */
  private readonly inactiveChatChanges = new Map<ChatID, number>()

  /**
   * Prune a chat with no open window once 100 message rows have changed in
   * it, down to the newest 50 (and the rows the chat always keeps). The gap
   * between the two means re-reading one evicted row never prunes again.
   */
  private countInactiveChatMessages(batch: DbResidentChangeBatch) {
    let due: ChatID[] | undefined
    for (const change of batch.changes) {
      if (change.kind !== DbObjectKind.Message || change.object == null) continue
      const chat = (change.object as Message).chatId
      if (this.db.fullChatWindows.isActive(chat)) continue
      const count = (this.inactiveChatChanges.get(chat) ?? 0) + 1
      if (count < INACTIVE_CHAT_PRUNE_AFTER) {
        this.inactiveChatChanges.set(chat, count)
        continue
      }
      this.inactiveChatChanges.delete(chat)
      ;(due ??= []).push(chat)
    }
    if (!due) return
    // After this batch is delivered: pruning notifies, and listeners must not nest.
    queueMicrotask(() => {
      if (this.stopping) return
      for (const chat of due!) this.db.pruneInactiveChatMessages(chat, INACTIVE_CHAT_KEEP)
    })
  }

  private readonly requestedLastMessages = new Set<string>()
  /** Of those, the ones the disk is being read for. */
  private readonly messageReads = new Map<MessageKey, Promise<void>>()

  /**
   * A query needs these messages and they are not resident: read them from
   * disk once (a missing row stays missing; no retry loop). A row that was
   * found is forgotten here, so if memory later evicts it (a window trim) the
   * query that still shows it can read it again. Settles once the disk was read.
   */
  async wantMessages(keys: readonly MessageKey[]): Promise<void> {
    this.readWanted(keys)
    await Promise.all(keys.map((key) => this.messageReads.get(key)))
  }

  private readWanted(keys: readonly MessageKey[]) {
    const wanted = keys.filter((key) => !this.requestedLastMessages.has(key))
    if (wanted.length === 0 || this.stopping) return
    for (const key of wanted) this.requestedLastMessages.add(key)
    if (this.requestedLastMessages.size > 10_000) this.requestedLastMessages.clear()
    const forgetFound = () => {
      for (const key of wanted) {
        if (this.db.get(this.db.ref(DbObjectKind.Message, key)) != null) this.requestedLastMessages.delete(key)
      }
    }
    const reading = this.db.hydrateObjects(DbObjectKind.Message, wanted)
    const read = reading.then(
      () => undefined,
      () => undefined,
    )
    for (const key of wanted) this.messageReads.set(key, read)
    void read.then(() => {
      for (const key of wanted) if (this.messageReads.get(key) === read) this.messageReads.delete(key)
    })
    void this.options.track(
      reading
        .then(() => this.fetchMissingMessages(wanted))
        .then(forgetFound)
        .catch((error: unknown) => {
          this.options.logger.warn("messages.hydrate.failed", { error })
        }),
    )
  }

  /** Bring the last messages of these chats to the device, from disk or the server. Never rejects. */
  private async fetchLastMessages(chatIds: readonly ChatID[]) {
    const keys = chatIds.flatMap((id) => {
      const last = this.committed.get(DbObjectKind.Chat, id)?.lastMsgId
      const key = last != null ? messageKey(id, last) : undefined
      return key && !this.committed.get(DbObjectKind.Message, key) ? [key] : []
    })
    if (keys.length === 0 || this.stopping) return
    await this.db.hydrateObjects(DbObjectKind.Message, keys).catch(() => undefined)
    // The server answers for one chat at a time.
    await Promise.all(keys.map((key) => this.fetchMissingMessages([key])))
  }

  private mediaCore: MediaCore | undefined

  /**
   * Upload a profile photo through the media core; resolves with its file
   * unique ID, or undefined without a media core. The job is released (or
   * cancelled, when it did not finish) either way, so nothing resumes later.
   */
  async uploadPhoto(file: Blob, fileName: string, mimeType: string): Promise<string | undefined> {
    const core = this.mediaCore
    if (!core) return undefined
    // Prepared as any photo: camera and location data gone, and a JPEG or PNG, the only types the server takes.
    const prepared = await core.prepareImage(file).catch(() => undefined)
    const source = prepared?.blob ?? (await withoutMetadata(file))
    const type = prepared?.kind === "photo" ? prepared.mimeType : mimeType
    if (type !== "image/jpeg" && type !== "image/png") return undefined
    const job = await core.uploads.start({ source, fileName: nameForType(fileName, "photo", type), mimeType: type, kind: UploadKind.PHOTO })
    let finished = false
    try {
      const complete = await core.uploads.completion(job.id)
      finished = true
      return complete.fileUniqueId
    } finally {
      if (finished) await core.releaseUpload(job.id).catch(() => undefined)
      else await core.cancelUpload(job.id).catch(() => undefined)
    }
  }

  /** Downloaded media: clear it, or change the most it may take. What a view shows stays until it is closed. */
  cachedMedia(change: { clear?: boolean; limitBytes?: number }): Promise<CachedMediaUsage> | undefined {
    const core = this.mediaCore
    if (!core) return undefined
    const run = async () => {
      if (change.limitBytes !== undefined) await core.updateSettings({ ...core.settings, cacheBudgetBytes: change.limitBytes })
      if (change.clear) await core.cache.clear()
      const { bytes, budgetBytes } = core.cache.usage()
      return { bytes, limitBytes: budgetBytes }
    }
    return run()
  }

  /** The chats read in this session: the purges at that time, and whether the device has the chat since. */
  private readonly chatReads = new Map<ChatID, { readonly purges: number; waiting: boolean; stored: boolean }>()

  private storesChat(chatId: ChatID) {
    return this.db.get(this.db.ref(DbObjectKind.Chat, chatId)) != null
  }

  /**
   * A chat is open, stored or not: read it from the server once per session,
   * and once more when it is here after the account could not reach it, or
   * lost it (its pins went with it). Not one made here that the server does not have.
   */
  wantChat(chatId: ChatID) {
    if (this.threads.instead(chatId) !== undefined) return
    if (this.db.get(this.db.ref(DbObjectKind.Chat, chatId))?.createState !== undefined) return
    const read = this.chatReads.get(chatId)
    if (!read) return this.readChat(chatId)
    if (read.waiting || !this.storesChat(chatId)) return
    if (!read.stored || wasPurgedSince(this.db, chatBucketId(chatId), read.purges)) this.readChat(chatId)
  }

  /**
   * A direct chat started on another device of the account comes as its first
   * message, or as a chat with no dialog, which is its place in the sidebar:
   * ask for it. The server has the dialog by then, so this opens nothing that
   * was closed. InlineKit asks too (`MissingDialogFetcher`), when the other
   * side wrote. A thread is listed as it comes (`listNewThread`).
   */
  private wantDirectChats(batch: DbResidentChangeBatch, arrived: readonly MessageKey[]) {
    const chats = new Map<ChatID, UserID | undefined>()
    for (const key of arrived) {
      const message = this.committed.get(DbObjectKind.Message, key)
      if (message) chats.set(message.chatId, message.peerUserId)
    }
    for (const change of batch.changes) {
      if (change.kind !== DbObjectKind.Chat || !change.object) continue
      const chat = change.object as Chat
      chats.set(chat.id, chat.peerUserId)
    }
    for (const [chatId, peerUserId] of chats) {
      if (peerUserId != null && !this.committed.get(DbObjectKind.Dialog, getDialogId({ peerUserId }))) this.wantChat(chatId)
    }
  }

  /**
   * The account left a space and joined it again, now or in the history a new
   * device replays: the space is back without the chats that went with it.
   * Updates name some of them, the catalog all.
   */
  private wantRejoinedSpaces(batch: DbResidentChangeBatch) {
    const rejoined = batch.changes.some(
      ({ kind, object }) =>
        kind === DbObjectKind.Space && object != null && wasPurgedSince(this.db, spaceBucketId((object as Space).id), this.catalogAsked),
    )
    if (rejoined) this.refreshCatalog()
  }

  /** Forget that a chat could not be had, so that opening it asks again. */
  retryChat(chatId: ChatID) {
    const read = this.chatReads.get(chatId)
    if (read && !read.waiting && !read.stored) this.chatReads.delete(chatId)
  }

  /**
   * `GET_CHAT`, as the Mac does when a chat opens. It brings the pinned
   * messages, and the chat itself when the device does not have it: a reply
   * thread is not in the account's list. What the server could not answer is
   * asked for on the next connection.
   */
  private readChat(chatId: ChatID) {
    if (this.stopping || this.options.sessionCatalog === false || this.chatReads.get(chatId)?.waiting) return
    if (this.realtime.connectionState !== "connected") {
      this.chatsAwaitingConnection.add(chatId)
      return
    }
    const read = { purges: changeRevision(this.db), waiting: true, stored: false }
    this.chatReads.set(chatId, read)
    const settled = () => {
      read.waiting = false
      read.stored = this.storesChat(chatId)
      if (!read.stored) this.options.onRosterChange?.("chat", chatId)
    }
    void this.options.track(
      this.realtime.execute(getChat({ peerId: inputPeerForChat(this.db, chatId) })).then(
        settled,
        (error: unknown) => {
          settled()
          if (isRefused(error)) return
          this.chatsAwaitingConnection.add(chatId)
          this.options.logger.warn("chat.refresh.failed", { error })
        },
      ),
    )
  }

  /**
   * Messages a query needs that are on neither the device nor in memory (a
   * reply thread's parent opened from a link): ask the server once
   * (`GET_MESSAGES`), per chat, while connected.
   */
  private readonly messagesAwaitingConnection = new Set<MessageKey>()
  private readonly chatsAwaitingConnection = new Set<ChatID>()

  /** What was asked for while offline, or not answered, is asked for once the connection opens. */
  private drainWaitingFetches() {
    for (const key of this.rosters.keys()) {
      const [scope, id] = key.split(":") as [RosterScope, string]
      this.retryRoster(scope, id)
    }
    const chats = [...this.chatsAwaitingConnection]
    this.chatsAwaitingConnection.clear()
    for (const chatId of chats) {
      this.readChat(chatId)
      this.options.onRosterChange?.("chat", chatId)
    }
    const keys = [...this.messagesAwaitingConnection]
    this.messagesAwaitingConnection.clear()
    if (keys.length > 0) void this.options.track(this.fetchMissingMessages(keys))
  }

  private async fetchMissingMessages(keys: readonly MessageKey[]) {
    if (this.stopping) return
    if (this.realtime.connectionState !== "connected") {
      for (const key of keys) this.messagesAwaitingConnection.add(key)
      return
    }
    const byChat = new Map<string, MessageID[]>()
    for (const key of keys) {
      if (this.committed.get(DbObjectKind.Message, key)) continue
      const [chat, message] = String(key).split(":")
      if (!chat || !message) continue
      const list = byChat.get(chat) ?? []
      list.push(message as MessageID)
      byChat.set(chat, list)
    }
    for (const [chat, messageIds] of byChat) {
      const chatId = chat as ChatID
      if (!this.committed.get(DbObjectKind.Chat, chatId)) continue
      try {
        for (let start = 0; start < messageIds.length && !this.stopping; start += MESSAGES_PER_REQUEST) {
          await this.realtime.execute(
            getMessages({ peerId: inputPeerForChat(this.db, chatId), messageIds: messageIds.slice(start, start + MESSAGES_PER_REQUEST) }),
          )
        }
      } catch (error) {
        this.options.logger.warn("messages.fetch.failed", { error })
      }
    }
  }

  /**
   * Evaluate `check` now and after every committed batch (before it is
   * published) until it returns true or the returned function is called.
   */
  watch(check: () => boolean): () => void {
    if (this.stopping || check()) return () => undefined
    this.watchers.add(check)
    return () => {
      this.watchers.delete(check)
    }
  }

  private runWatchers() {
    for (const check of Array.from(this.watchers)) {
      try {
        if (check()) this.watchers.delete(check)
      } catch (error) {
        this.watchers.delete(check)
        this.options.logger.error("watch.failed", { error })
      }
    }
  }

  newMessages(since: number): readonly string[] {
    return this.feed.since(since)
  }

  newReactions(since: number): readonly NewReaction[] {
    return this.reactions.since(since)
  }

  /** Sync scopes that stopped retrying. */
  syncStalls(): SyncStall[] | undefined {
    const sync: SyncEngine | undefined = this.realtime.sync
    const stalls = sync?.stalledBuckets() ?? []
    return stalls.length > 0 ? stalledSync(stalls, this.committed) : undefined
  }

  /** Retry stalled sync scopes, and a first catalog that failed, now. */
  retrySync() {
    this.realtime.sync?.retryStalledBuckets()
    if (this.firstLoad() === "failed") {
      this.catalogAttempts = 0
      this.ensureCatalog()
    }
    this.options.onState()
  }

  /** Recompute queries that read these messages (an overlay changed). */
  displayChanged(messageKeys: readonly string[]) {
    this.options.onDisplayChange?.({ messageKeys })
  }

  /**
   * Tell the server this session is over (`LOG_OUT`), waiting at most
   * `timeoutMs`. Offline, or on any failure, it returns at once: sign-out
   * always completes locally. The token the server clears is not a
   * revocation.
   */
  async logOutOnServer(timeoutMs: number): Promise<"loggedOut" | "skipped" | "failed"> {
    this.leaving = true
    if (this.realtime.connectionState !== "connected") return "skipped"
    try {
      return (await logOutOnServer(this.realtime, timeoutMs)) ? "loggedOut" : "failed"
    } catch (error) {
      this.options.logger.warn("session.logout.failed", { error })
      return "failed"
    }
  }

  /**
   * Hand `LOG_OUT` to the open connection now, without the outbox, and
   * return its answer (at most `timeoutMs`; offline: `skipped`). Sign-out
   * does not wait for it: the erase starts at once, and the frame already
   * handed to the socket goes out before the socket closes. Best-effort: a
   * session the server never heard about ends when its token is revoked.
   */
  sendLogOut(timeoutMs: number): Promise<"loggedOut" | "skipped" | "failed"> {
    this.leaving = true
    if (this.realtime.connectionState !== "connected") return Promise.resolve("skipped")
    return this.realtime.client
      .callRpc(Method.LOG_OUT, { oneofKind: "logOut", logOut: {} }, { timeoutMs })
      .then(
        (answer) => (answer?.oneofKind === "logOut" && answer.logOut.loggedOut ? "loggedOut" : "failed"),
        () => "failed" as const,
      )
  }

  get isStorageFull() {
    return this.storageFull
  }

  storageState(): StorageState {
    if (this.storageFull) return "full"
    return this.storage.kind
  }

  connectionState(): ConnectionState {
    const state = this.realtime.connectionState
    if (state !== "connected" && !this.realtime.connection.constraints.networkAvailable) {
      return "waitingForNetwork"
    }
    const sync: SyncEngine | undefined = this.realtime.sync
    return state === "connected" && sync?.catchingUp ? "updating" : state
  }

  /**
   * The state of the first chat catalog while this device has none of the
   * account's chats: an empty sidebar then says nothing about the account.
   */
  firstLoad(): CoreResource["firstLoad"] {
    if (!this.startedEmpty || this.catalogState === "done") return undefined
    return this.catalogState === "idle" && this.catalogAttempts >= MAX_CATALOG_ATTEMPTS ? "failed" : "loading"
  }

  /** A sent file is uploading, over a connection. */
  uploading(): boolean {
    return this.sends?.sending === true && this.realtime.connectionState === "connected"
  }

  clientKeyFor(message: Message) {
    return this.identity.clientKeyFor(message)
  }

  windowState(chatId: ChatID) {
    return this.windows.state(chatId)
  }

  draftFor(chatId: ChatID) {
    return draftFor(this.view, chatId)
  }

  windowKeys(chatId: ChatID) {
    return this.db.fullChatWindows.keys(chatId)
  }

  windowAtLatest(chatId: ChatID) {
    const windows = this.db.fullChatWindows
    return windows.isActive(chatId) ? windows.isAtLatest(chatId) : true
  }

  /**
   * Stop realtime and close the replica without deleting it. Accepted local
   * commits are flushed first (`Db.closePersistence`).
   */
  async stop(options: { erase?: boolean } = {}): Promise<void> {
    if (this.#setupTimer !== undefined) {
      clearTimeout(this.#setupTimer)
      this.#setupTimer = undefined
    }
    if (this.stopping) return
    this.stopping = true
    this.prefetch.stop()
    this.feed.stop()
    this.reactions.stop()
    this.compose.stop()
    this.agentWork.stop()
    this.agentSettings.stop()
    this.botAccess.stop()
    this.suggestions.stop()
    this.chatMedia.stop()
    this.relatedThreads.stop()
    this.remoteSearch.stop()
    this.sends?.stop()
    this.overlay.clear()
    this.watchers.clear()
    const errors: unknown[] = []
    try {
      await this.realtime.stop()
    } catch (error) {
      errors.push(error)
    }
    this.windows.closeAll()
    try {
      // Sign-out erases this account's jobs, staged sources and cache (invariant 10).
      await this.media?.stop({ erase: options.erase === true })
    } catch (error) {
      errors.push(error)
    }
    try {
      await this.auth.logout()
    } catch (error) {
      errors.push(error)
    }
    this.auth.dispose()
    try {
      // A read after close would reopen the replica: the engine stops first.
      await this.search?.stop()
    } catch (error) {
      errors.push(error)
    }
    try {
      await this.db.closePersistence()
    } catch (error) {
      errors.push(error)
    }
    for (const detach of this.detach.splice(0)) detach()
    if (errors.length > 0) {
      this.options.logger.warn("account.stop.unclean", { count: errors.length })
    }
  }
}
