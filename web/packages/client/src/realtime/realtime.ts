import { ConnectionError_Reason, Method, RpcError_Code, Update, type ConnectionInit, type RpcError, type RpcResult } from "@inline-chat/protocol/core"
import {
  chatId as toChatId,
  messageId,
  parseInlineId,
  protocolId,
  type ChatID,
  type MessageID,
  type UserID,
} from "@inline/ids"
import { Log, type LogLevel } from "@inline/log"
import { getRealtimeUrl } from "@inline/config"
import { AsyncChannel } from "../utils/async-channel"
import { Emitter } from "../utils/emitter"
import type { AuthSession, AuthStore } from "../auth"
import {
  DatabaseCommitError,
  type Db,
} from "../database"
import {
  DbObjectKind,
  messageKey,
  type Chat,
  type PendingTransaction,
} from "../database/models"
import { readBeforeRemoval, removeLocalMessage } from "../database/local-message"
import { DbQueryPlanType } from "../database/types"
import { ProtocolClient } from "./client/protocol-client"
import { ConnectionManager } from "./connection/connection-manager"
import type { ClientEvent, RealtimeConnectionState } from "./types"
import { WebSocketTransport } from "./transport/ws-transport"
import { TransportError, type Transport } from "./transport/transport"
import type {
  InlineProtocolPublicKey,
  InlineProtocolRuntime,
} from "@inline-chat/protocol/secure/connection"
import { NegotiatingTransport } from "./transport/negotiating-transport"
import { buildConnectionInit, type ClientIdentity } from "./transport/v3-connection-init"
import type { InlineProtocolKeyStore } from "./transport/v3-credentials"
import { V3SessionUpgrader } from "./transport/v3-session-upgrade"
import { V3Transport, v3RealtimeUrl } from "./transport/v3-transport"
import type {
  LocalTransaction,
  Readiness,
  Transaction,
  TransactionError,
  TransactionWrapper,
} from "./transactions"
import {
  createChat,
  CreateChatTransaction,
  createSubthread,
  CreateSubthreadTransaction,
  decodePendingTransaction,
  getChat,
  getMessages,
  SendMessageTransaction,
  Transactions,
  TransactionErrors,
  TransactionFailure,
} from "./transactions"
import { chatOfContext } from "./transactions/helpers"
import { TransactionId } from "./transactions/transaction-id"
import {
  applyUpdates,
  DeferredMessageUpdateOwner,
  forgetLiveMessageChanges,
  bindAccountUser,
  changeRevision,
  deferredMessageKeysFromRpcResult,
  deferredMessageKeysFromUpdates,
  hydrateDeletedMessages,
  hydrateNamedMessages,
  unsureMessages,
  updatesOfAnswer,
} from "./updates"
import { peerOfChat } from "./updates/unread-count"
import { SyncEngine } from "./sync"
import {
  failedMessageResend,
  stageFailedMessageResend,
} from "./message-resend"
import type {
  CreateThreadInput,
  MessageActionAnswer,
} from "./realtime-service"
import { ReservedChatIDPool } from "./reserved-chat-id-pool"
import type { OutgoingSend } from "./transactions/lanes"

export type RealtimeClientOptions = {
  auth: AuthStore
  db: Db
  url?: string
  logLevel?: LogLevel
  logger?: Log
  transport?: Transport
  buildNumber?: number
  layer?: number
  /** What this client reports about itself when it connects. */
  identity?: ClientIdentity
  /**
   * Opt in to the V3 secure transport with fallback to V2. Ignored when a
   * `transport` is passed. Without it the client uses V2 only.
   */
  v3?: RealtimeV3Options
  /** Enabled by default. Pass false only for isolated transaction tests/tools. */
  sync?: SyncEngine | false
  /** How long a connected `query` waits for its answer. Default `QUERY_TIMEOUT_MS`. */
  queryTimeoutMs?: number
  /**
   * Messages the owner sends itself (media, which upload first) and accepted
   * before this start, with when: they keep their places in their chats among
   * the outbox's. Read once the pending transactions are loaded.
   */
  pendingSends?: () => Iterable<{ readonly send: OutgoingSend; readonly at: number }>
  /**
   * Transactions the owner keeps in records of its own, accepted before this
   * start: they are restored with the outbox's, in the order all of them were
   * accepted. Read once the pending transactions are loaded.
   */
  pendingWork?: () => Iterable<PendingWork>
  /** What becomes of a reply thread made here (`replyThread`). Without it only the server makes them. */
  threads?: ThreadOwner
  connection?: {
    authTimeoutMs?: number
    backgroundGraceMs?: number
    wakeProbeTimeoutMs?: number
    backoffDelayMs?: (attempt: number) => number
  }
}

export type RealtimeV3Options = {
  runtime: InlineProtocolRuntime
  /** Pinned server keys. */
  rsaPublicKeys: readonly InlineProtocolPublicKey[]
  /** Where the account's permanent key lives. Erased on sign-out and revocation. */
  keyStore: InlineProtocolKeyStore
  /** Upgrade a bearer session to V3 in the background after a V2 open. */
  upgrade?: boolean
}

/**
 * What the owner does when the server has a thread made here under another ID,
 * or will not make it (`host/moved-threads.ts`).
 */
export type ThreadOwner = {
  /** Read from the disk what `move` needs. */
  read(from: ChatID): Promise<void>
  /** In the commit that stores the server's answer: what was written in one goes to the other. */
  move(from: ChatID, to: ChatID): void
  /** That commit failed: nothing moved. */
  undo(from: ChatID): void
  /** The one a thread turned out to be. */
  to(chatId: ChatID): ChatID | undefined
  /** The server will not make this one. */
  refused(chatId: ChatID, parentChatId: ChatID): void
}

/** What an earlier session accepted, and when (`admit`). */
export type PendingWork = {
  readonly id: TransactionId
  readonly transaction: Transaction
  readonly acceptedAt: number
}

export type ExecuteOptions = {
  /**
   * Called once the transaction and its optimistic rows are durably
   * committed on this device, before the request is answered.
   */
  onAccepted?: () => void
  /** The ID it was accepted under (`admit`). Default a new one. */
  id?: TransactionId
}

type TransactionContinuation = {
  resolve: (value: RpcResult["result"] | undefined) => void
  reject: (error: Error) => void
}

/** A page takes a second at most; a slow connection may need several for a large one. */
const QUERY_TIMEOUT_MS = 30_000
/**
 * Queued calls sent and not answered at once. Sync and probes need room beside
 * them (the Mac's `maximumOutstandingTransactions`).
 */
const MAX_UNANSWERED = 32
/** Local commits of one acknowledged result before it settles as uncertain. */
export const MAX_RESULT_SETTLEMENT_ATTEMPTS = 8

type PendingResultSettlement = {
  wrapper: TransactionWrapper
  rpcResult: RpcResult["result"]
  attempt: number
  timer: ReturnType<typeof setTimeout> | null
}

type MessageActionAnswerWaiter = {
  resolve: (answer: MessageActionAnswer | undefined) => void
  timer: ReturnType<typeof setTimeout>
}

type RealtimeLifecycleState =
  | "starting"
  | "running"
  | "stopping"
  | "stopped"

const sentUpdates = (result: RpcResult["result"]): Update[] => {
  if (result.oneofKind === "sendMessage") return result.sendMessage.updates
  return result.oneofKind === "forwardMessages" ? result.forwardMessages.updates : []
}

/** A thread made here that the server has under another ID. */
const movedThread = (transaction: Transaction, result: RpcResult["result"]) =>
  transaction instanceof CreateSubthreadTransaction ? transaction.movedBy(result) : undefined

const isLocalTransaction = (transaction: Transaction): transaction is LocalTransaction =>
  (transaction as LocalTransaction).localOnly === true

const validateCreateThreadInput = (
  value: CreateThreadInput,
): CreateThreadInput => {
  const input = value as Partial<CreateThreadInput>
  const participants = Array.isArray(input.participants)
    ? input.participants.map((participant) =>
        parseInlineId<"user">(participant, { positive: true }),
      )
    : []
  const spaceId =
    input.spaceId == null
      ? undefined
      : parseInlineId<"space">(input.spaceId, {
          positive: true,
        })
  // A public space thread has no participant list (every member sees it);
  // a home or private thread names its people (server createChat rules).
  const publicSpaceThread = input.isPublic === true && input.spaceId != null
  if (
    typeof input.isPublic !== "boolean" ||
    (participants.length === 0 && !publicSpaceThread) ||
    (participants.length > 0 && publicSpaceThread) ||
    participants.length > 100 ||
    participants.some((participant) => participant == null) ||
    (input.title != null && typeof input.title !== "string") ||
    (input.emoji != null && typeof input.emoji !== "string") ||
    (input.spaceId != null && spaceId == null)
  ) {
    throw new TypeError("Invalid Inline create-thread input")
  }
  return {
    isPublic: input.isPublic,
    participants: participants as UserID[],
    ...(typeof input.title === "string"
      ? { title: input.title }
      : {}),
    ...(typeof input.emoji === "string"
      ? { emoji: input.emoji }
      : {}),
    ...(spaceId ? { spaceId } : {}),
  }
}

export class RealtimeClient {
  readonly transport: Transport
  readonly client: ProtocolClient
  readonly connection: ConnectionManager
  readonly auth: AuthStore
  readonly db: Db
  readonly sync?: SyncEngine

  connectionState: RealtimeConnectionState = "idle"

  private readonly connectionInfo: { buildNumber?: number; layer?: number }
  private readonly log: Log
  private readonly stateChannel = new AsyncChannel<RealtimeConnectionState>()
  private readonly stateEmitter = new Emitter<RealtimeConnectionState>()
  private readonly transactions: Transactions
  private readonly deferredMessageUpdates: DeferredMessageUpdateOwner
  private readonly reservedChatIDPool: ReservedChatIDPool
  /** Threads made here that the server has yet to answer for. */
  private readonly creations = new Map<ChatID, Promise<ChatID>>()
  private readonly transactionContinuations = new Map<string, TransactionContinuation>()
  private readonly pendingResultSettlements = new Map<
    string,
    PendingResultSettlement
  >()
  private flushTask: Promise<void> | null = null
  private listenersStarted = false
  private lifecycleState: RealtimeLifecycleState = "stopped"
  private lifecycleGeneration = 0
  private startTask: Promise<void> | null = null
  private stopTask: Promise<void> | null = null
  private readonly activeClientEventTasks = new Set<Promise<void>>()
  private readonly activeOwnerTasks = new Set<Promise<unknown>>()
  private readonly messageActionAnswers = new Map<bigint, MessageActionAnswer>()
  private readonly messageActionAnswerWaiters = new Map<
    bigint,
    Set<MessageActionAnswerWaiter>
  >()
  private readonly queryTimeoutMs: number
  private restoredTransactions = false
  private readonly identity: ClientIdentity | undefined
  private readonly v3KeyStore: InlineProtocolKeyStore | undefined
  private readonly pendingSends: RealtimeClientOptions["pendingSends"]
  private readonly pendingWork: RealtimeClientOptions["pendingWork"]
  private readonly threads: ThreadOwner | undefined
  private lastAcceptedAt = 0

  constructor(options: RealtimeClientOptions) {
    const baseLogger = options.logger ?? new Log("RealtimeV2", options.logLevel)
    this.log = baseLogger

    this.auth = options.auth
    this.db = options.db
    this.deferredMessageUpdates = new DeferredMessageUpdateOwner(
      this.db,
    )
    // The update layer needs the account to recognize its own removals.
    bindAccountUser(this.db, () => this.auth.getState().currentUserId)

    const resolvedLayer = options.layer ?? 2
    this.connectionInfo = {
      ...(options.buildNumber != null ? { buildNumber: options.buildNumber } : {}),
      layer: resolvedLayer,
    }

    const url = options.url ?? getRealtimeUrl()
    this.identity = options.identity
    this.v3KeyStore = options.transport ? undefined : options.v3?.keyStore

    const createV2 = () =>
      new WebSocketTransport({
        url,
        logLevel: options.logLevel,
        logger: baseLogger.withScope("WebSocketTransport"),
      })

    const v3 = options.v3
    if (options.transport) {
      this.transport = options.transport
    } else if (v3) {
      const accountId = () => this.auth.getState().currentUserId
      const v3Url = v3RealtimeUrl(url)
      this.transport = new NegotiatingTransport({
        createV2,
        createV3: () =>
          new V3Transport({
            url: v3Url,
            runtime: v3.runtime,
            rsaPublicKeys: v3.rsaPublicKeys,
            keyStore: v3.keyStore,
            accountId,
            logLevel: options.logLevel,
            logger: baseLogger.withScope("V3Transport"),
          }),
        hasV3Credentials: async () => {
          const id = accountId()
          return id != null && (await v3.keyStore.get(id))?.state === "bound"
        },
        hasBearer: () => this.auth.getToken() != null,
        ...(v3.upgrade
          ? {
              upgrade: new V3SessionUpgrader({
                url: v3Url,
                runtime: v3.runtime,
                rsaPublicKeys: v3.rsaPublicKeys,
                keyStore: v3.keyStore,
                source: () => {
                  const userId = accountId()
                  const token = this.auth.getToken()
                  return userId && token ? { userId, token } : null
                },
                logger: baseLogger.withScope("V3SessionUpgrader"),
              }),
            }
          : {}),
        logLevel: options.logLevel,
        logger: baseLogger.withScope("NegotiatingTransport"),
      })
    } else {
      this.transport = createV2()
    }

    this.queryTimeoutMs = options.queryTimeoutMs ?? QUERY_TIMEOUT_MS
    this.pendingSends = options.pendingSends
    this.pendingWork = options.pendingWork
    this.threads = options.threads
    this.client = new ProtocolClient({
      transport: this.transport,
      getConnectionInit: () => this.getConnectionInit(),
      logLevel: options.logLevel,
      logger: baseLogger.withScope("ProtocolClient"),
    })
    this.connection = new ConnectionManager({
      session: this.client,
      logger: baseLogger.withScope("ConnectionManager"),
      authTimeoutMs: options.connection?.authTimeoutMs,
      backgroundGraceMs:
        options.connection?.backgroundGraceMs,
      wakeProbeTimeoutMs:
        options.connection?.wakeProbeTimeoutMs,
      backoffDelayMs: options.connection?.backoffDelayMs,
    })

    this.sync =
      options.sync === false
        ? undefined
        : options.sync ??
          new SyncEngine({
            db: this.db,
            client: { callRpc: (...call) => this.client.callRpcInTurn(...call) },
            logger: baseLogger.withScope("Sync"),
          })
    this.transactions = new Transactions(baseLogger.withScope("Transactions"))
    this.reservedChatIDPool = new ReservedChatIDPool(
      this.db,
      this,
      baseLogger.withScope("ReservedChatIDPool"),
    )

    this.startListeners()
  }

  async start(): Promise<void> {
    if (this.stopTask) {
      await this.stopTask
      return await this.start()
    }
    if (this.lifecycleState === "running") return
    if (this.startTask) return await this.startTask

    const generation = ++this.lifecycleGeneration
    this.lifecycleState = "starting"
    const task = this.performStart(generation)
    this.startTask = task
    try {
      await task
    } finally {
      if (this.startTask === task) this.startTask = null
    }
  }

  async stop() {
    if (this.stopTask) return await this.stopTask
    if (
      this.lifecycleState === "stopped" &&
      this.activeClientEventTasks.size === 0 &&
      this.activeOwnerTasks.size === 0 &&
      !this.flushTask
    ) {
      return
    }

    const startTask = this.startTask
    this.lifecycleState = "stopping"
    this.lifecycleGeneration += 1
    this.updateConnectionState("idle")
    this.sync?.connectionInterrupted()
    const task = this.performStop(startTask)
    this.stopTask = task
    try {
      await task
    } finally {
      if (this.stopTask === task) this.stopTask = null
    }
  }

  private async performStart(generation: number) {
    try {
      await this.drainTrackedTasks(this.activeOwnerTasks)
      if (!this.isCurrentLifecycle(generation, "starting")) return
      if (!this.getConnectionInit()) {
        throw new Error("not-authorized")
      }
      await this.restorePendingTransactions()
      if (!this.isCurrentLifecycle(generation, "starting")) return
      this.updateConnectionState("connecting")
      await this.connection.setAuthAvailable(true)
      if (!this.isCurrentLifecycle(generation, "starting")) return
      await this.connection.start()
      if (!this.isCurrentLifecycle(generation, "starting")) return
      this.lifecycleState = "running"
    } catch (error) {
      if (this.isCurrentLifecycle(generation, "starting")) {
        this.lifecycleState = "stopped"
        this.updateConnectionState("idle")
        await this.connection.stop().catch(() => undefined)
      }
      throw error
    }
  }

  private async performStop(startTask: Promise<void> | null) {
    const errors: unknown[] = []
    try {
      await this.connection.stop()
    } catch (error) {
      errors.push(error)
    }
    if (startTask) {
      try {
        await startTask
      } catch (error) {
        errors.push(error)
      }
    }
    try {
      await this.connection.stop()
    } catch (error) {
      errors.push(error)
    }
    await this.drainTrackedTasks(this.activeClientEventTasks)
    if (this.flushTask) await Promise.allSettled([this.flushTask])
    try {
      await this.sync?.stop()
    } catch (error) {
      errors.push(error)
    }

    for (const [id, settlement] of this.pendingResultSettlements) {
      if (settlement.timer) clearTimeout(settlement.timer)
      const continuation = this.transactionContinuations.get(id)
      continuation?.reject(
        new TransactionFailure(TransactionErrors.stopped()),
      )
      this.transactionContinuations.delete(id)
    }
    this.pendingResultSettlements.clear()
    for (const waiters of this.messageActionAnswerWaiters.values()) {
      for (const waiter of waiters) {
        clearTimeout(waiter.timer)
        waiter.resolve(undefined)
      }
    }
    this.messageActionAnswerWaiters.clear()
    this.messageActionAnswers.clear()

    const pending = this.transactions.reset()
    for (const wrapper of pending) {
      if (!wrapper.transaction.persistence) {
        try {
          await wrapper.transaction.cancelled?.(this.db, this.auth)
        } catch (error) {
          errors.push(error)
        }
      }
      const continuation = this.transactionContinuations.get(wrapper.id)
      if (continuation) {
        continuation.reject(new TransactionFailure(TransactionErrors.stopped()))
        this.transactionContinuations.delete(wrapper.id)
      }
    }
    this.restoredTransactions = false
    await this.drainTrackedTasks(this.activeOwnerTasks)
    this.lifecycleState = "stopped"
    if (errors.length === 1) throw errors[0]
    if (errors.length > 1) {
      throw new AggregateError(
        errors,
        "Inline realtime could not stop cleanly",
      )
    }
  }

  async startSession(session: AuthSession) {
    await this.auth.login(session)
    await this.start()
  }

  async stopSession() {
    const userId = this.auth.getState().currentUserId
    await this.stop()
    await this.connection.setAuthAvailable(false)
    // The permanent key must not outlive the session it was bound to.
    if (userId != null) await this.v3KeyStore?.erase(userId)
    await this.auth.logout()
  }

  private getConnectionInit(): ConnectionInit | null {
    const token = this.auth.getToken()
    if (!token) return null

    return buildConnectionInit({
      token,
      ...(this.connectionInfo.buildNumber != null ? { buildNumber: this.connectionInfo.buildNumber } : {}),
      ...(this.connectionInfo.layer != null ? { layer: this.connectionInfo.layer } : {}),
      ...(this.identity ? { identity: this.identity } : {}),
    })
  }

  connectionStates() {
    return this.stateChannel
  }

  onConnectionState(listener: (state: RealtimeConnectionState) => void) {
    return this.stateEmitter.subscribe(listener)
  }

  waitForMessageActionAnswer(
    interactionId: bigint,
    options: { timeoutMs?: number } = {},
  ): Promise<MessageActionAnswer | undefined> {
    if (interactionId <= 0n || !this.isRealtimeActive()) {
      return Promise.resolve(undefined)
    }
    const cached = this.messageActionAnswers.get(interactionId)
    if (cached) {
      this.messageActionAnswers.delete(interactionId)
      return Promise.resolve(cached)
    }
    return new Promise((resolve) => {
      const waiters =
        this.messageActionAnswerWaiters.get(interactionId) ?? new Set()
      const waiter: MessageActionAnswerWaiter = {
        resolve,
        timer: setTimeout(() => {
          waiters.delete(waiter)
          if (waiters.size === 0) {
            this.messageActionAnswerWaiters.delete(interactionId)
          }
          resolve(undefined)
        }, options.timeoutMs ?? 15_000),
      }
      waiters.add(waiter)
      this.messageActionAnswerWaiters.set(interactionId, waiters)
    })
  }

  execute(
    transaction: Transaction,
    options?: ExecuteOptions,
  ): Promise<RpcResult["result"] | undefined> {
    return this.executeTransaction(transaction, options)
  }

  async mutateAccepted(transaction: Transaction): Promise<{ readonly answer: Promise<RpcResult["result"] | undefined> }> {
    if (!transaction.persistence) {
      throw new TypeError(
        "Only durable Inline mutations expose local acceptance",
      )
    }
    let accepted = false
    let resolveAcceptance!: () => void
    let rejectAcceptance!: (error: unknown) => void
    const acceptance = new Promise<void>((resolve, reject) => {
      resolveAcceptance = resolve
      rejectAcceptance = reject
    })
    const onAccepted = () => {
      accepted = true
      resolveAcceptance()
    }
    const answer = this.executeTransaction(transaction, { onAccepted })
    void answer.catch((error: unknown) => {
      if (!accepted) {
        rejectAcceptance(error)
      } else if (
        error instanceof TransactionFailure &&
        error.kind === "stopped"
      ) {
        this.log.debug("transaction.accepted.deferred", {
          method: transaction.method,
        })
      } else {
        this.log.warn("transaction.accepted.failed", {
          method: transaction.method,
          error,
        })
      }
    })
    await acceptance
    return { answer }
  }

  /**
   * Resolves once the server has a thread made here (`createThread`), or when
   * the connection ends before it could say so: its making goes on by itself.
   * Rejects when the server will not make it.
   */
  threadMade(chatId: ChatID): Promise<void> {
    const answer = this.creations.get(chatId)
    if (!answer || this.connectionState !== "connected") return Promise.resolve()
    return new Promise((resolve, reject) => {
      const unsubscribe = this.onConnectionState((state) => {
        if (state !== "connected") resolve()
      })
      answer.finally(unsubscribe).then(() => resolve(), reject)
    })
  }

  /** The thread's ID as soon as it is in the outbox (`threadMade`); without a reserved one, once the server made it. */
  async createThread(input: CreateThreadInput): Promise<ChatID> {
    const validatedInput = validateCreateThreadInput(input)
    const context = {
      title: validatedInput.title,
      emoji: validatedInput.emoji,
      isPublic: validatedInput.isPublic,
      spaceId: validatedInput.spaceId,
      participants: validatedInput.participants.map((userId) => ({
        userId: protocolId(userId),
      })),
    }

    try {
      const consumption = await this.reservedChatIDPool.consumeCached(
        async (reservation) => {
          const { chatId } = reservation
          const { answer } = await this.mutateAccepted(createChat({ ...context, reservedChatId: chatId }))
          this.making(chatId, answer.then(() => chatId))
          return chatId
        },
      )
      if (consumption.consumed) return consumption.value
    } catch (error) {
      this.log.warn("transaction.create.reservation_fallback", {
        error,
      })
    }

    const result = await this.mutate(createChat(context))
    if (
      !result ||
      result.oneofKind !== "createChat" ||
      !result.createChat.chat ||
      !result.createChat.dialog ||
      result.createChat.dialog.chatId !== result.createChat.chat.id
    ) {
      throw new TransactionFailure(TransactionErrors.invalid())
    }
    const exactChatId = parseInlineId<"chat">(
      result.createChat.chat.id,
      { positive: true },
    )
    if (exactChatId == null) {
      throw new TransactionFailure(TransactionErrors.invalid())
    }
    return exactChatId
  }

  /** The server is asked to make a thread that is here already. It resolves with the ID the server has it under. */
  private making(chatId: ChatID, made: Promise<ChatID>) {
    this.creations.set(chatId, made)
    const settled = () => void this.creations.delete(chatId)
    made.then(settled, settled)
  }

  /**
   * The thread of a message, to open at once, connected or not: the one it
   * has, or one made here under an ID reserved ahead. `made` is its ID once
   * the server has it, which is another one when somebody else started the
   * thread first (`ThreadOwner`); it rejects when the server will not make it.
   * Undefined without a reserved ID: only the server can make it then.
   */
  async replyThread(thread: {
    parentChatId: ChatID
    parentMessageId: MessageID
    title?: string
  }): Promise<{ readonly chatId: ChatID; readonly made: Promise<ChatID> } | undefined> {
    if (!this.threads) return undefined
    const { parentChatId, parentMessageId } = thread
    await this.db.hydrateObjects(DbObjectKind.Message, [messageKey(parentChatId, parentMessageId)])
    let chatId = this.replyThreadOf(parentChatId, parentMessageId)
    if (chatId === undefined) {
      try {
        const consumption = await this.reservedChatIDPool.consumeCached(async ({ chatId: reservedChatId }) => {
          // Asked for twice, it is still one thread: the first made it while this one waited its turn.
          const known = this.replyThreadOf(parentChatId, parentMessageId)
          if (known !== undefined) return known
          const transaction = createSubthread({ ...thread, reservedChatId })
          const { answer } = await this.mutateAccepted(transaction)
          this.making(reservedChatId, answer.then((result) => transaction.createdChatId(result)))
          return reservedChatId
        })
        if (consumption.consumed) chatId = consumption.value
      } catch (error) {
        this.log.warn("transaction.create.reservation_fallback", { error })
      }
    }
    return chatId === undefined ? undefined : { chatId, made: this.creations.get(chatId) ?? Promise.resolve(chatId) }
  }

  /**
   * Ask again for the thread of a message that the server would not make,
   * before what was written in it is sent again: it may have been too busy,
   * no more. Nothing for any other chat.
   */
  remakeReplyThread(chatId: ChatID): Promise<void> {
    // Two resends in one moment ask for it once: a second ask that is refused would call a thread that exists refused.
    const running = this.remaking.get(chatId)
    if (running) return running
    const remake = this.askAgainForReplyThread(chatId).finally(() => this.remaking.delete(chatId))
    this.remaking.set(chatId, remake)
    return remake
  }

  private readonly remaking = new Map<ChatID, Promise<void>>()

  private async askAgainForReplyThread(chatId: ChatID): Promise<void> {
    const chat = this.db.get(this.db.ref(DbObjectKind.Chat, chatId))
    if (chat?.createState !== "failed" || chat.parentChatId === undefined || chat.parentMessageId === undefined) return
    const { parentChatId, parentMessageId, description, emoji } = chat
    const transaction = new CreateSubthreadTransaction(
      { parentChatId, parentMessageId, ...(chat.untitled ? {} : { title: chat.title }), description, emoji, reservedChatId: chatId, reservationClaimed: true },
      { restored: true },
    )
    const { answer } = await this.mutateAccepted(transaction)
    this.making(chatId, answer.then((result) => transaction.createdChatId(result)))
  }

  /** The thread this device knows a message to have, made here or not. One the server refused is none. */
  private replyThreadOf(parentChatId: ChatID, parentMessageId: MessageID): ChatID | undefined {
    const replies = this.db.get(this.db.ref(DbObjectKind.Message, messageKey(parentChatId, parentMessageId)))?.replies
    if (replies) return toChatId(replies.chatId)
    const threads = this.db.queryCollection<DbObjectKind.Chat, Chat, DbQueryPlanType.Objects>(
      DbQueryPlanType.Objects,
      DbObjectKind.Chat,
      (chat) => chat.parentChatId === parentChatId && chat.parentMessageId === parentMessageId && chat.createState !== "failed",
    )
    return (threads.find((chat) => chat.createState === undefined) ?? threads[0])?.id
  }

  private async executeTransaction(
    transaction: Transaction,
    { onAccepted, id: transactionId = TransactionId.generate() }: ExecuteOptions = {},
  ): Promise<RpcResult["result"] | undefined> {
    const lifecycleGeneration = this.lifecycleGeneration
    if (!this.acceptsTransactions()) {
      throw new TransactionFailure(TransactionErrors.stopped())
    }
    if (
      transaction.kind.kind === "mutation" &&
      transaction.kind.config.transient === true &&
      this.connectionState !== "connected"
    ) {
      throw new TransactionFailure(
        TransactionErrors.notConnected(),
      )
    }
    transaction.beforeExecute?.(this.db)

    if (isLocalTransaction(transaction)) {
      this.db.batch(() => {
        transaction.optimistic?.(this.db, this.auth)
      })
      await transaction.runLocal({ auth: this.auth, db: this.db, stopRealtime: () => this.stop() })
      return undefined
    }

    try {
      if (transaction.persistence || transaction.optimistic) {
        if (transaction.reads) await this.readFor(transaction)
        await this.db.commit(() => {
          const acceptedAt = this.admit(transactionId, transaction)
          transaction.prepare?.(this.db, this.auth)
          if (transaction.persistence) {
            this.db.insert({
              kind: DbObjectKind.PendingTransaction,
              id: transactionId,
              type: transaction.persistence.type,
              replayPolicy:
                transaction.persistence.replayPolicy,
              context: transaction.context,
              createdAt: acceptedAt,
              status: "pending",
            })
          }
          transaction.optimistic?.(this.db, this.auth)
        })
      }
    } catch (error) {
      this.settle(transactionId, transaction)
      await transaction.failed?.(
        TransactionErrors.invalid(),
        this.db,
        this.auth,
      )
      throw new TransactionFailure(TransactionErrors.invalid(), {
        cause: error,
      })
    }
    this.prepareAcceptedMessageWindow(transaction)
    onAccepted?.()

    if (
      lifecycleGeneration !== this.lifecycleGeneration ||
      !this.acceptsTransactions()
    ) {
      throw new TransactionFailure(TransactionErrors.stopped())
    }

    return await new Promise<RpcResult["result"] | undefined>((resolve, reject) => {
      this.transactionContinuations.set(transactionId, { resolve, reject })
      this.transactions.enqueue(transaction, { id: transactionId })
      this.log.trace("transaction.queued", {
        method: transaction.method,
      })
      if (this.connectionState === "connected") {
        void this.flushQueue()
      }
    })
  }

  private async readFor({ reads }: Transaction) {
    if (reads?.length) await this.db.hydrateObjects(DbObjectKind.Message, [...reads])
  }

  /**
   * A transaction is accepted, in the commit that stores it: it takes its
   * place in its lane, and is executed under this ID after the commit. When,
   * for the record.
   */
  admit(id: TransactionId, transaction: Transaction): number {
    this.transactions.admit(id, transaction)
    return this.acceptedNow()
  }

  /** An admitted transaction will not be executed: its commit failed. */
  settle(id: TransactionId, transaction: Transaction) {
    this.transactions.settle(id, transaction)
  }

  /** Take a message's place in its chat now; it is executed later (media, once uploaded). When, as for `admit`. */
  admitSend(send: OutgoingSend): number {
    this.transactions.admitSend(send)
    return this.acceptedNow()
  }

  /** Now, but after everything accepted before, also in the same millisecond: a restart goes by it. */
  private acceptedNow() {
    this.lastAcceptedAt = Math.max(Date.now(), this.lastAcceptedAt + 1)
    return this.lastAcceptedAt
  }

  /** An admitted message ended without being answered here: the next one in its chat may go. */
  settleSend(send: OutgoingSend) {
    this.transactions.settleSend(send)
  }

  /** Take back a message that waits its turn. False once the server may have it. */
  cancelUnsent(send: OutgoingSend): boolean {
    const wrapper = this.transactions.cancelUnsent(send)
    if (!wrapper) return false
    const continuation = this.transactionContinuations.get(wrapper.id)
    this.transactionContinuations.delete(wrapper.id)
    continuation?.reject(new TransactionFailure(TransactionErrors.stopped()))
    return true
  }

  /**
   * Read something from the server. One that is not answered in time rejects
   * with `timeout`, so what waits for it can say so and ask again; an answer
   * that comes later is still stored. Time without a connection does not
   * count: the request goes out again on the next one, unless it was given up.
   */
  query(transaction: Transaction): Promise<RpcResult["result"] | undefined> {
    const answer = this.execute(transaction)
    return new Promise((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined
      const wait = (state: RealtimeConnectionState) => {
        clearTimeout(timer)
        if (state !== "connected") return
        timer = setTimeout(() => {
          this.log.warn("query.timeout", { method: transaction.method })
          stop()
          this.transactions.abandon(transaction)
          reject(new TransactionFailure(TransactionErrors.timeout()))
        }, this.queryTimeoutMs)
      }
      const unsubscribe = this.onConnectionState(wait)
      const stop = () => {
        clearTimeout(timer)
        unsubscribe()
      }
      wait(this.connectionState)
      answer.finally(stop).then(resolve, reject)
    })
  }

  async mutate(transaction: Transaction): Promise<RpcResult["result"] | undefined> {
    return await this.execute(transaction)
  }

  async resendMessage(
    chatId: ChatID,
    messageId: MessageID,
  ): Promise<RpcResult["result"] | undefined> {
    const exactChatId = parseInlineId<"chat">(chatId, {
      positive: true,
    })
    const exactMessageId = parseInlineId<"message">(messageId)
    if (
      exactChatId == null ||
      exactMessageId == null ||
      BigInt(exactMessageId) === 0n
    ) {
      throw new TypeError("Invalid Inline failed-message identity")
    }
    if (!this.isRealtimeActive()) {
      throw new Error("Inline realtime must be started before resending")
    }
    const resend = failedMessageResend(
      this.db,
      exactChatId,
      exactMessageId,
    )
    if (this.transactionContinuations.has(resend.outbox.id)) {
      throw new Error("Inline failed message is already being resent")
    }

    await this.db.commit(() => {
      stageFailedMessageResend(this.db, resend)
    })
    this.prepareAcceptedMessageWindow(resend.transaction)
    if (!this.isRealtimeActive()) {
      throw new TransactionFailure(TransactionErrors.stopped())
    }

    return await new Promise<RpcResult["result"] | undefined>((resolve, reject) => {
      this.transactionContinuations.set(resend.outbox.id, {
        resolve,
        reject,
      })
      this.transactions.enqueue(resend.transaction, {
        id: resend.outbox.id,
        date: new Date(resend.outbox.createdAt),
      })
      if (this.connectionState === "connected") {
        void this.flushQueue()
      }
    })
  }

  async cancelPendingMessage(
    chatId: ChatID,
    messageId: MessageID,
  ): Promise<boolean> {
    if (!this.acceptsTransactions()) {
      throw new TransactionFailure(TransactionErrors.stopped())
    }
    const exactChatId = parseInlineId<"chat">(chatId, { positive: true })
    const exactMessageId = parseInlineId<"message">(messageId)
    if (
      exactChatId == null ||
      exactMessageId == null ||
      BigInt(exactMessageId) === 0n
    ) {
      throw new TypeError("Invalid Inline pending-message identity")
    }
    // First, so nothing waits between finding the send and removing it.
    await readBeforeRemoval(this.db, exactChatId, exactMessageId)

    // While it waits, a message in a thread that turned out to be another one still names the old one (`runTransaction`).
    const queued = this.transactions.holdQueued(
      ({ transaction }) =>
        transaction instanceof SendMessageTransaction &&
        (this.threads?.to(transaction.context.chatId) ?? transaction.context.chatId) === exactChatId &&
        transaction.context.temporaryMessageId === exactMessageId,
    )
    if (queued.length > 1) {
      this.transactions.releaseHeldQueued(
        queued.map((wrapper) => wrapper.id),
      )
      throw new Error("Inline pending message has ambiguous durable sends")
    }
    if (queued.length === 1) {
      const wrapper = queued[0]!
      try {
        await this.db.commit(() => {
          this.removePendingTransaction(wrapper.id, wrapper.transaction)
          removeLocalMessage(this.db, exactChatId, exactMessageId)
        })
      } catch (error) {
        this.transactions.releaseHeldQueued([wrapper.id])
        throw error
      }
      this.transactions.removeHeldQueued(wrapper.id)
      const continuation = this.transactionContinuations.get(wrapper.id)
      this.transactionContinuations.delete(wrapper.id)
      continuation?.reject(
        new TransactionFailure(TransactionErrors.stopped()),
      )
      return true
    }

    let failed: ReturnType<typeof failedMessageResend>
    try {
      failed = failedMessageResend(
        this.db,
        exactChatId,
        exactMessageId,
      )
    } catch {
      return false
    }
    await this.db.commit(() => {
      this.db.delete(
        this.db.ref(DbObjectKind.PendingTransaction, failed.outbox.id),
      )
      removeLocalMessage(this.db, exactChatId, exactMessageId)
    })
    return true
  }

  cancelTransactions(predicate: (transaction: Transaction) => boolean) {
    const cancelled = this.transactions.cancel((wrapper) => predicate(wrapper.transaction))
    for (const wrapper of cancelled) {
      void wrapper.transaction.cancelled?.(this.db, this.auth)
      const continuation = this.transactionContinuations.get(wrapper.id)
      if (continuation) {
        continuation.reject(new TransactionFailure(TransactionErrors.stopped()))
        this.transactionContinuations.delete(wrapper.id)
      }
    }
  }

  private async startListeners() {
    if (this.listenersStarted) return
    this.listenersStarted = true

    ;(async () => {
      for await (const event of this.connection.events) {
        if (event.type === "turn") {
          event.came()
          continue
        }
        if (!this.isRealtimeActive()) continue
        const task = this.handleClientEvent(event)
        this.activeClientEventTasks.add(task)
        try {
          await task
        } catch (error) {
          // One event that fails to apply (a failed commit, storage full) must not
          // end the loop: every later update, RPC result and ack would go unhandled
          // while the socket stays up. Sync repairs the missed update from its sequence.
          this.log.error("realtime.event.failed", { error, event: event.type })
        } finally {
          this.activeClientEventTasks.delete(task)
        }
      }
    })().catch((error) => {
      this.log.error("realtime.listener.crashed", { error })
    })

    ;(async () => {
      for await (const _ of this.transactions.queueStream) {
        if (
          !this.isRealtimeActive() ||
          this.connectionState !== "connected"
        ) {
          continue
        }
        await this.flushQueue()
      }
    })().catch((error) => {
      this.log.error("transaction.loop.crashed", { error })
    })
  }

  private async handleClientEvent(event: ClientEvent) {
    switch (event.type) {
      case "open":
        this.log.trace("realtime.connection.open")
        // What was in flight goes back to the queue before anyone hears of the connection:
        // a request they make on it would be put back too, and sent twice.
        const ambiguous = this.transactions.requeueAll()
        forgetLiveMessageChanges(this.db)
        this.updateConnectionState("connected")
        await this.failAmbiguousTransactions(ambiguous)
        await this.flushQueue()
        if (this.sync) await this.sync.connectionOpened()
        if (this.sync) {
          this.trackOwnerTask(
            this.reservedChatIDPool.refillIfNeeded(),
            (error) => {
              this.log.warn("reserved_chat_ids.refill.failed", {
                error,
              })
            },
          )
        }
        break

      case "connecting":
        this.sync?.connectionInterrupted()
        this.updateConnectionState("connecting")
        break

      case "ack":
        this.transactions.ack(event.msgId)
        break

      case "rpcResult":
        await this.completeTransaction(event.msgId, event.rpcResult)
        break

      case "rpcError":
        await this.failTransaction(event.msgId, event.rpcError)
        break

      case "updates":
        this.log.trace("realtime.updates.received", {
          count: event.updates.updates.length,
        })
        this.captureMessageActionAnswers(event.updates.updates)
        if (this.sync) {
          await this.sync.processPush(event.updates.updates)
        } else {
          await this.db.hydrateDeferredUpdatesForMessageKeys(
            deferredMessageKeysFromUpdates(
              event.updates.updates,
            ),
          )
          applyUpdates(this.db, event.updates.updates)
        }
        break

      case "authInvalidated":
        this.log.warn("realtime.auth.invalidated", {
          reason: event.reason,
        })
        // Only the explicit revocation signal may discard durable credentials.
        const stop = event.reason === ConnectionError_Reason.SESSION_REVOKED ? this.stopSession() : this.stop()
        void stop.catch((error: unknown) => {
          this.log.error("realtime.auth.stop_failed", { error })
        })
        break

      default:
        break
    }
  }

  private flushQueue(): Promise<void> {
    if (this.flushTask) return this.flushTask

    const task = this.drainQueue()
    this.flushTask = task
    void task.then(
      () => {
        if (this.flushTask === task) this.flushTask = null
      },
      () => {
        if (this.flushTask === task) this.flushTask = null
      },
    )

    return task
  }

  private async drainQueue() {
    while (
      this.isRealtimeActive() &&
      this.connectionState === "connected" &&
      this.transactions.unanswered < MAX_UNANSWERED
    ) {
      const dequeued = this.transactions.dequeue((transaction) => this.readiness(transaction))
      if (!dequeued) return
      if (dequeued.state === "failed") {
        await this.failBlockedTransaction(dequeued.wrapper)
        continue
      }
      const outcome = await this.runTransaction(dequeued.wrapper)
      if (outcome === "paused") return
    }
  }

  /**
   * A thread made here opens before the server has made it (`createState`).
   * The server works on a connection's calls side by side, so what is about
   * the thread waits until it is there, and fails when it was refused.
   */
  private readiness(transaction: Transaction): Readiness {
    // Asks whether it is there.
    if (transaction.method === Method.GET_CHAT) return "ready"
    const chatId = chatOfContext(transaction.context)
    if (chatId === undefined) return "ready"
    // It is another thread there: a message goes to that one (`runTransaction`), the rest was about this one.
    if (this.threads?.to(chatId) !== undefined) return transaction.inThread ? "ready" : "failed"
    const state = this.db.get(this.db.ref(DbObjectKind.Chat, chatId))?.createState
    return state === undefined ? "ready" : state === "pending" ? "waiting" : "failed"
  }

  private async failBlockedTransaction(wrapper: {
    id: string
    transaction: Transaction
  }) {
    const error = TransactionErrors.dependencyFailed()
    try {
      await this.commitTransactionFailure(
        wrapper.id,
        wrapper.transaction,
        error,
      )
    } catch (failureError) {
      this.log.error("transaction.blocked.persist_failed", {
        method: wrapper.transaction.method,
        error: failureError,
      })
    }
    const continuation = this.transactionContinuations.get(wrapper.id)
    this.transactionContinuations.delete(wrapper.id)
    continuation?.reject(new TransactionFailure(error))
  }

  private async runTransaction(wrapper: TransactionWrapper): Promise<"processed" | "paused"> {
    const chatId = chatOfContext(wrapper.transaction.context)
    const to = chatId === undefined ? undefined : this.threads?.to(chatId)
    if (to !== undefined && wrapper.transaction.inThread) wrapper.transaction = wrapper.transaction.inThread(to)
    const transaction = wrapper.transaction
    wrapper.asked = changeRevision(this.db)
    try {
      const msgId = await this.client.sendRpc(transaction.method, transaction.input(transaction.context))
      this.transactions.running(wrapper.id, msgId)
      return "processed"
    } catch (error) {
      if (!(error instanceof TransportError)) {
        this.log.error("transaction.send.invalid", {
          method: transaction.method,
          error,
        })
        await this.failUnsendableTransaction(wrapper)
        return "processed"
      }

      this.log.warn("transaction.send.paused", {
        method: transaction.method,
        error,
      })
      this.transactions.requeue(wrapper.id)

      if (!this.isRealtimeActive()) return "paused"

      this.updateConnectionState("connecting")
      try {
        await this.connection.reconnectAfterFailure(
          "transaction-send-failed",
        )
      } catch (reconnectError) {
        this.log.error("realtime.reconnect.failed", {
          error: reconnectError,
        })
      }
      return "paused"
    }
  }

  private async failUnsendableTransaction(wrapper: { id: string; transaction: Transaction }) {
    const [failedWrapper] = this.transactions.cancel((candidate) => candidate.id === wrapper.id)
    if (!failedWrapper) return

    const txError = TransactionErrors.invalid()
    try {
      await this.commitTransactionFailure(
        wrapper.id,
        failedWrapper.transaction,
        txError,
      )
    } catch (error) {
      this.log.error("transaction.unsendable.persist_failed", {
        method: failedWrapper.transaction.method,
        error,
      })
    }

    const continuation = this.transactionContinuations.get(wrapper.id)
    this.transactionContinuations.delete(wrapper.id)
    continuation?.reject(new TransactionFailure(txError))
  }

  private async failAmbiguousTransactions(
    wrappers: Array<{ id: string; transaction: Transaction }>,
  ) {
    const error = TransactionErrors.ambiguousResult()
    for (const wrapper of wrappers) {
      this.log.warn("transaction.result.ambiguous", {
        method: wrapper.transaction.method,
      })
      try {
        await this.commitTransactionFailure(
          wrapper.id,
          wrapper.transaction,
          error,
        )
      } catch (failureError) {
        this.log.error("transaction.ambiguous.persist_failed", {
          method: wrapper.transaction.method,
          error: failureError,
        })
      }
      const continuation = this.transactionContinuations.get(wrapper.id)
      this.transactionContinuations.delete(wrapper.id)
      continuation?.reject(new TransactionFailure(error))
    }
  }

  private async completeTransaction(msgId: bigint, rpcResult: RpcResult["result"]) {
    const wrapper = this.transactions.complete(msgId)
    if (!wrapper) return

    await this.settleTransactionResult(wrapper, rpcResult)
  }

  private async settleTransactionResult(
    wrapper: TransactionWrapper,
    rpcResult: RpcResult["result"],
  ) {

    const transaction = wrapper.transaction
    const continuation = this.transactionContinuations.get(wrapper.id)

    try {
      await this.readFor(transaction)
      const moved = movedThread(transaction, rpcResult)
      if (moved) await this.threads?.read(moved.from)
      await this.db.hydrateDeferredUpdatesForMessageKeys(
        deferredMessageKeysFromRpcResult(rpcResult),
      )
      await hydrateDeletedMessages(this.db, updatesOfAnswer(rpcResult))
      const sent = sentUpdates(rpcResult)
      await hydrateNamedMessages(this.db, sent)
      let unsure: ReturnType<typeof unsureMessages> = []
      const stored = this.db.commit(() => {
        // Not before the reads above: a page of updates can apply meanwhile.
        unsure = unsureMessages(this.db, sent)
        transaction.apply(rpcResult, this.db, wrapper.asked)
        if (moved) {
          this.threads?.move(moved.from, moved.to)
          this.transactions.joinSends(moved.from, moved.to)
        }
        this.removePendingTransaction(
          wrapper.id,
          transaction,
        )
      })
      if (moved) stored.catch(() => this.threads?.undo(moved.from))
      await stored
      try {
        transaction.afterCommit?.(rpcResult, this.db)
      } catch (error) {
        this.log.error("transaction.after_commit.failed", {
          method: transaction.method,
          error,
        })
      }
      if (this.sync) {
        this.trackOwnerTask(this.sync.processAnswer(rpcResult), (error) => {
          this.log.error("sync.answer.failed", { method: transaction.method, error })
        })
        if (transaction.recordedIn !== undefined) this.sync.readChat(transaction.recordedIn)
        if (transaction.stale && transaction.kind.kind === "mutation") this.sync.readAccount()
      }
      if (unsure.length > 0) {
        this.trackOwnerTask(this.confirmSent(unsure[0]!.chatId, unsure.map(({ messageId }) => messageId)), (error) => {
          this.log.debug("transaction.confirm_sent.failed", { method: transaction.method, error })
        })
      }
      this.clearPendingResultSettlement(wrapper.id)
      this.transactionContinuations.delete(wrapper.id)
      continuation?.resolve(rpcResult)
      await this.flushQueue()
    } catch (error) {
      if (
        error instanceof DatabaseCommitError ||
        error instanceof AggregateError
      ) {
        this.scheduleResultSettlement(wrapper, rpcResult)
        return
      }
      this.log.error("transaction.apply.failed", {
        method: transaction.method,
        error,
      })
      const txError = TransactionErrors.invalid()
      this.clearPendingResultSettlement(wrapper.id)
      this.transactionContinuations.delete(wrapper.id)
      try {
        await this.commitTransactionFailure(
          wrapper.id,
          transaction,
          txError,
        )
      } catch (failureError) {
        this.log.error("transaction.invalid.persist_failed", {
          method: transaction.method,
          error: failureError,
        })
      }
      continuation?.reject(new TransactionFailure(txError))
      await this.flushQueue()
    }
  }

  /** These went out from here. Sync may have had them before the answer came, and seen them go again. */
  private async confirmSent(chatId: ChatID, messageIds: MessageID[]) {
    const result = await this.query(getMessages({ peerId: peerOfChat(this.db, chatId), messageIds, again: true }))
    if (result?.oneofKind !== "getMessages") return
    const found = new Set(result.getMessages.messages.map(({ id }) => messageId(id)))
    const gone = messageIds.filter((id) => !found.has(id))
    if (gone.length > 0) await this.dropMessages(chatId, gone)
  }

  /** The server has none of these any more, and said so ahead of the update that tells. */
  async dropMessages(chatId: ChatID, messageIds: readonly MessageID[]) {
    const deleteMessages = { peerId: peerOfChat(this.db, chatId), messageIds: messageIds.map(protocolId) }
    const deleted = Update.create({ update: { oneofKind: "deleteMessages", deleteMessages } })
    await hydrateDeletedMessages(this.db, [deleted])
    await this.db.commit(() => void applyUpdates(this.db, [deleted]))
  }

  private scheduleResultSettlement(
    wrapper: TransactionWrapper,
    rpcResult: RpcResult["result"],
  ) {
    const previous = this.pendingResultSettlements.get(wrapper.id)
    if (previous?.timer) return
    const attempt = (previous?.attempt ?? 0) + 1
    if (attempt > MAX_RESULT_SETTLEMENT_ATTEMPTS) {
      // The server applied the request but storage keeps refusing the
      // result. Stop retrying in this session and settle as uncertain: the
      // durable intent row is left as it was, so a restart reconciles it
      // (replay-safe intents resend with the same random ID) and sync
      // delivers the server's state meanwhile. Never shown as failed.
      this.pendingResultSettlements.delete(wrapper.id)
      const continuation = this.transactionContinuations.get(wrapper.id)
      this.transactionContinuations.delete(wrapper.id)
      this.log.error("transaction.result.persist_abandoned", {
        method: wrapper.transaction.method,
        attempts: attempt - 1,
      })
      continuation?.reject(
        new TransactionFailure(TransactionErrors.ambiguousResult()),
      )
      return
    }
    const delayMs = Math.min(5_000, 50 * 2 ** (attempt - 1))
    const settlement: PendingResultSettlement = {
      wrapper,
      rpcResult,
      attempt,
      timer: null,
    }
    settlement.timer = setTimeout(() => {
      settlement.timer = null
      if (!this.isRealtimeActive()) return
      const task = this.settleTransactionResult(
        settlement.wrapper,
        settlement.rpcResult,
      )
      this.activeClientEventTasks.add(task)
      void task.finally(() => {
        this.activeClientEventTasks.delete(task)
      })
    }, delayMs)
    this.pendingResultSettlements.set(wrapper.id, settlement)
    if (attempt <= 3 || attempt % 12 === 0) {
      this.log.warn("transaction.result.persist_retry", {
        method: wrapper.transaction.method,
        attempt,
        delayMs,
      })
    }
  }

  private clearPendingResultSettlement(id: string) {
    const settlement = this.pendingResultSettlements.get(id)
    if (settlement?.timer) clearTimeout(settlement.timer)
    this.pendingResultSettlements.delete(id)
  }

  private async failTransaction(msgId: bigint, rpcError: RpcError) {
    const wrapper = this.transactions.complete(msgId)
    if (!wrapper) return
    const error = TransactionErrors.rpcError(rpcError.code, rpcError.message, rpcError.errorCode)
    const { transaction } = wrapper
    const made =
      transaction instanceof CreateChatTransaction || transaction instanceof CreateSubthreadTransaction
        ? transaction.context.reservedChatId
        : undefined
    if (made === undefined) return this.refuse(wrapper, error)
    const settling =
      transaction instanceof CreateSubthreadTransaction
        ? this.settleRefusedReplyThread(wrapper, transaction, made, error)
        : this.settleRefusedThread(wrapper, made, error)
    // This loop brings the answer it waits for.
    this.trackOwnerTask(settling, (cause) => {
      this.log.error("transaction.create.settle_failed", { error: cause })
    })
  }

  /**
   * An ID is reserved for a week. Refused for that alone, the thread of a
   * message can still be made, under another one: what was written here goes there.
   */
  private async settleRefusedReplyThread(
    wrapper: TransactionWrapper,
    { context }: CreateSubthreadTransaction,
    chatId: ChatID,
    error: TransactionError,
  ) {
    if (error.kind === "rpc-error" && error.errorCode === RpcError_Code.BAD_REQUEST) {
      const { reservedChatId: _used, reservationClaimed: _claimed, ...thread } = context
      try {
        const result = await this.execute(createSubthread(thread))
        if (result) return await this.settleTransactionResult(wrapper, result)
      } catch (cause) {
        // Stopped before it was told: the outbox still has it, and the next start asks again.
        if (!(cause instanceof TransactionFailure) || cause.kind !== "rpc-error") return
      }
    }
    this.threads?.refused(chatId, context.parentChatId)
    await this.failWaiting(chatId)
    return this.refuse(wrapper, error)
  }

  /** What waits for a thread the server will not make fails while the thread is still here to say so (`readiness`). */
  private async failWaiting(chatId: ChatID) {
    const waiting = this.transactions.cancelQueued(({ transaction }) => chatOfContext(transaction.context) === chatId)
    for (const blocked of waiting) await this.failBlockedTransaction(blocked)
  }

  /**
   * A thread is made once: the server refuses to make it again when only the
   * answer was lost, with the connection. It has it, then, and gives it to
   * its maker.
   */
  private async settleRefusedThread(wrapper: TransactionWrapper, chatId: ChatID, error: TransactionError) {
    const { id, transaction } = wrapper
    try {
      await this.execute(getChat({ peerId: { type: { oneofKind: "chat", chat: { chatId: protocolId(chatId) } } } }))
    } catch (cause) {
      // Stopped before it was told: the outbox still has it, and the next start asks again.
      if (!(cause instanceof TransactionFailure) || cause.kind !== "rpc-error") return
      await this.failWaiting(chatId)
      return this.refuse(wrapper, error)
    }
    await this.db.commit(() => this.removePendingTransaction(id, transaction))
    const continuation = this.transactionContinuations.get(id)
    this.transactionContinuations.delete(id)
    continuation?.resolve(undefined)
    await this.flushQueue()
  }

  private async refuse(wrapper: TransactionWrapper, error: TransactionError) {
    const transaction = wrapper.transaction
    const continuation = this.transactionContinuations.get(wrapper.id)
    this.transactionContinuations.delete(wrapper.id)

    try {
      await this.commitTransactionFailure(
        wrapper.id,
        transaction,
        error,
      )
    } catch (failureError) {
      this.log.error("transaction.rpc_failure.persist_failed", {
        method: transaction.method,
        error: failureError,
      })
    }
    continuation?.reject(new TransactionFailure(error))
    await this.flushQueue()
  }

  private async restorePendingTransactions() {
    if (this.restoredTransactions) return
    await this.db.hydrateKinds([DbObjectKind.PendingTransaction])
    const records = this.db
      .queryCollection<
        DbObjectKind.PendingTransaction,
        PendingTransaction,
        DbQueryPlanType.Objects
      >(
        DbQueryPlanType.Objects,
        DbObjectKind.PendingTransaction,
        (record) => record.status === "pending",
      )

    const restored: PendingWork[] = []
    try {
      for (const record of records) {
        const transaction = decodePendingTransaction(record)
        if (transaction) {
          restored.push({ id: record.id, transaction, acceptedAt: record.createdAt })
          continue
        }
        this.log.warn("outbox.restore.unsupported", {
          type: record.type,
        })
        await this.commitAtStart(() => {
          this.db.replace({ ...record, status: "failed" })
        })
      }
      restored.push(...(this.pendingWork?.() ?? []))
      restored.sort((left, right) => left.acceptedAt - right.acceptedAt)
      for (const { transaction } of restored) {
        await this.commitAtStart(() => {
          transaction.optimistic?.(this.db, this.auth)
        })
      }
      for (const { send, at } of this.pendingSends?.() ?? []) {
        this.lastAcceptedAt = Math.max(this.lastAcceptedAt, at)
        this.transactions.admitSend(send, at)
      }
      for (const { id, transaction, acceptedAt } of restored) {
        this.lastAcceptedAt = Math.max(this.lastAcceptedAt, acceptedAt)
        this.prepareAcceptedMessageWindow(transaction)
        this.transactions.enqueue(transaction, {
          id,
          date: new Date(acceptedAt),
          acceptedAt,
        })
      }
      this.restoredTransactions = true
    } catch (error) {
      this.restoredTransactions = false
      this.log.error("outbox.restore.failed", { error })
      throw error
    }
  }

  /** A write that a full disk may refuse: the app starts without it, and what waits goes out all the same. */
  private async commitAtStart(write: () => void) {
    try {
      await this.db.commit(write)
    } catch (error) {
      this.log.warn("outbox.restore.write_failed", { error })
    }
  }

  private removePendingTransaction(
    id: string,
    transaction: Transaction,
  ) {
    if (!transaction.persistence) return
    this.db.delete(this.db.ref(DbObjectKind.PendingTransaction, id))
  }

  /**
   * A refused message stays in the outbox, to be sent again from there
   * (`message-resend.ts`), as long as it is in its chat. Nothing else does.
   */
  private keepRefusedMessage(
    id: string,
    transaction: Transaction,
  ) {
    if (!transaction.persistence) return
    const ref = this.db.ref(DbObjectKind.PendingTransaction, id)
    const record = this.db.get(ref)
    if (!record) return
    if (transaction instanceof SendMessageTransaction && transaction.isStored(this.db)) this.db.replace({ ...record, status: "failed" })
    else this.db.delete(ref)
  }

  private async commitTransactionFailure(
    id: string,
    transaction: Transaction,
    error: TransactionError,
  ) {
    if (transaction.reads) await this.readFor(transaction)
    return this.db.commit(() => {
      transaction.failed?.(error, this.db, this.auth)
      this.keepRefusedMessage(id, transaction)
    })
  }

  private prepareAcceptedMessageWindow(
    transaction: Transaction,
  ) {
    const intent = transaction.messageWindowIntent
    if (!intent || intent.type !== "promote-latest") return
    this.trackOwnerTask(
      this.db.promoteResidentMessageWindowToLatest(intent.chatId),
      (error) => {
        this.log.warn("message_window.promote_latest.failed", {
          method: transaction.method,
          error,
        })
      },
    )
  }

  private captureMessageActionAnswers(
    updates: Parameters<typeof applyUpdates>[1],
  ) {
    for (const update of updates) {
      if (update.update.oneofKind !== "messageActionAnswered") {
        continue
      }
      const answer: MessageActionAnswer = {
        interactionId:
          update.update.messageActionAnswered.interactionId,
        ui: update.update.messageActionAnswered.ui,
      }
      if (answer.interactionId <= 0n) continue
      const waiters = this.messageActionAnswerWaiters.get(
        answer.interactionId,
      )
      if (!waiters || waiters.size === 0) {
        this.messageActionAnswers.set(answer.interactionId, answer)
        while (this.messageActionAnswers.size > 64) {
          const oldest = this.messageActionAnswers.keys().next().value
          if (oldest == null) break
          this.messageActionAnswers.delete(oldest)
        }
        continue
      }
      this.messageActionAnswerWaiters.delete(answer.interactionId)
      for (const waiter of waiters) {
        clearTimeout(waiter.timer)
        waiter.resolve(answer)
      }
    }
  }

  private acceptsTransactions() {
    return (
      this.lifecycleState === "starting" ||
      this.lifecycleState === "running"
    )
  }

  private isRealtimeActive() {
    return (
      this.lifecycleState === "starting" ||
      this.lifecycleState === "running"
    )
  }

  private isCurrentLifecycle(
    generation: number,
    state: RealtimeLifecycleState,
  ) {
    return (
      generation === this.lifecycleGeneration &&
      this.lifecycleState === state
    )
  }

  private trackOwnerTask(
    task: Promise<unknown>,
    onError: (error: unknown) => void,
  ) {
    this.activeOwnerTasks.add(task)
    void task.then(
      () => {
        this.activeOwnerTasks.delete(task)
      },
      (error: unknown) => {
        this.activeOwnerTasks.delete(task)
        onError(error)
      },
    )
  }

  private async drainTrackedTasks<T>(
    tasks: Set<Promise<T>>,
  ) {
    while (tasks.size > 0) {
      await Promise.allSettled(Array.from(tasks))
    }
  }

  private updateConnectionState(state: RealtimeConnectionState) {
    if (this.connectionState === state) return
    this.connectionState = state
    void this.stateChannel.send(state)
    this.stateEmitter.emit(state)
  }
}
