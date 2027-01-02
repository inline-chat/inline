import {
  AgentThreadContext,
  DialogFollowMode,
  GetChatHistoryMode,
  Member_Role,
  MessageEntity_Type,
  MessageMedia,
  NotificationSettings_Mode,
  RpcError_Code,
  SearchMessagesFilter,
  SyncSkippedSequence_Reason,
  Update,
  UpdateComposeAction_ComposeAction,
  UserSettings,
  type Chat,
  type Dialog,
  type DialogNotificationSettings_Mode,
  type InputPeer,
  type Message,
  type MessageEntity,
  type MessageReplies,
  type Method,
  type RpcCall,
  type RpcResult,
  type User,
} from "@inline-chat/protocol/core"
import { DemoAgentSettings } from "./demo-agent-settings"
import { DemoAgentTurn } from "./demo-agent-turn"
import { excludeLinkPreviews, removeLinkPreview } from "./demo-link-preview"
import type { DemoAccount, DemoChatPlan } from "./demo-account"
import { DemoAccountCalls } from "./demo-account-calls"
import { badRequest, fail, unsequenced } from "./demo-answers"
import {
  closeForm,
  decided,
  encodeExtras,
  extrasFromJson,
  extrasOf,
  extrasToJson,
  mediaKindOf,
  type DemoExtras,
  type DemoModelMessage,
} from "./demo-content"
import { DemoLazyMessages } from "./demo-lazy-messages"
import type { DemoUser } from "./demo-people"
import { chatPeersToUsers, inputPeersToChats, userPeer } from "./demo-peers"
import {
  DEMO_RESTORE_MARGIN,
  unknownPastMargin,
  type DemoChatInfo,
  type DemoDialogOverrides,
  type DemoMadeThread,
  type DemoPersistedChat,
  type DemoPersistedState,
} from "./demo-persisted-state"
import { orderBetween } from "../host/dialog-place"
import { DemoFolderCalls } from "./demo-folder-calls"
import { DemoSpaceCalls } from "./demo-space-calls"
import { DemoThreadCalls } from "./demo-thread-calls"
import { DemoTransferError, DemoTransfers } from "./demo-transfers"
import { SeededRandom } from "./rng"
import {
  ServerModel,
  chatPeer,
  encodeDialog,
  encodeMessage,
  type BucketId,
  type ModelChat,
  type ModelMessage,
  type ModelPush,
  type ModelSession,
  type RpcOutcome,
} from "./server-model"
import { inputPeerChatId } from "./server-model/protocol"

/**
 * The server model for the demo: `ServerModel` with the seeded account held
 * lazily (`DemoLazyMessages`), and everything a whole client needs that the
 * test model leaves out:
 *
 * - history in every mode, `getChats`, `getChat`, `getMessages`, answered
 *   from the plan without materializing a chat;
 * - direct messages (user peers on the wire, `demo-peers.ts`), users with
 *   names, usernames and avatars, spaces with rosters and roles, public and
 *   private threads, participants added and removed;
 * - message content (media, entities, forwards, bot blocks, buttons and
 *   forms) on every message the model encodes, pushes included;
 * - uploads and downloads (`demo-transfers.ts`), sends with media and
 *   entities, edits, deletes, reactions, forwards, pins;
 * - new threads and reply threads (`createChat`, `createSubthread`);
 * - the account's own pages (`demo-account-calls.ts`), spaces, members and
 *   groups (`demo-space-calls.ts`), and what is done to a thread as a whole
 *   (`demo-thread-calls.ts`);
 * - dialog actions (pin, archive, open, order, mark unread, notification
 *   and follow modes), read state with "read all", user settings;
 * - compose actions, bot buttons and forms with answers and failures on a
 *   control, server search in a chat and over people.
 *
 * Every change is reported to `onChange`, so the world can persist it. What a
 * restart must keep is exported by `persistedState()` and restored by
 * `restore()`.
 */

export type DemoModelChange = { kind: "chat"; chatId: bigint } | { kind: "user" }

export type DemoActionSettings = {
  /** The next N button or form invocations fail. */
  failNext: number
  /** Share of invocations that fail (0 to 1). */
  failureRate: number
  /** How long the bot takes to answer. */
  answerDelayMs: number
}

export type DemoComposeAction = keyof typeof COMPOSE_ACTIONS

const COMPOSE_ACTIONS = {
  typing: UpdateComposeAction_ComposeAction.TYPING,
  uploadingPhoto: UpdateComposeAction_ComposeAction.UPLOADING_PHOTO,
  uploadingDocument: UpdateComposeAction_ComposeAction.UPLOADING_DOCUMENT,
  uploadingVideo: UpdateComposeAction_ComposeAction.UPLOADING_VIDEO,
  recordingVoice: UpdateComposeAction_ComposeAction.RECORDING_VOICE,
  working: UpdateComposeAction_ComposeAction.WORKING,
} as const

export const composeActionFor = (action: DemoComposeAction | null) =>
  action == null ? UpdateComposeAction_ComposeAction.NONE : COMPOSE_ACTIONS[action]

/** `ServerModel`'s private journal and broadcast. */
type ModelInternals = {
  journal<T extends Update | SyncSkippedSequence_Reason>(bucketId: BucketId, build: (seq: number, date: number) => T): T
  broadcast(push: ModelPush, exceptSession?: number): void
}

/** What happened to a planned chat since: where it is, who sees it, and whether the message it answers is gone. */
type PlanChange = Partial<Pick<DemoChatPlan, "spaceId" | "isPublic" | "participants" | "orphan">>

const ascending = (left: bigint, right: bigint) => (left < right ? -1 : left > right ? 1 : 0)

const SELF_USER: Omit<DemoUser, "id"> = { firstName: "Demo", lastName: "Account", username: "demo", avatar: true }

const TRANSFER_KINDS = new Set(["createUpload", "saveUploadPart", "getUploadState", "finishUpload", "cancelUpload", "getFilePart"])

/** How far back in a chat the search over all chats looks. */
const SEARCHED_PER_CHAT = 400

export class DemoServerModel extends ServerModel {
  readonly account: DemoAccount
  readonly transfers: DemoTransfers
  readonly actionSettings: DemoActionSettings = { failNext: 0, failureRate: 0, answerDelayMs: 600 }
  onChange: ((change: DemoModelChange) => void) | undefined
  /** The account sent a message. */
  onSent: ((message: DemoModelMessage) => void) | undefined
  /** Runs a server event later (a bot's answer). The world replaces it to track its timers. */
  schedule: (delayMs: number, run: () => void) => void = (delayMs, run) => {
    setTimeout(run, delayMs)
  }
  /** The account's own latest compose action (`SEND_COMPOSE_ACTION`). */
  ownCompose: { chatId: string; action: number; at: number } | undefined

  private readonly internals!: ModelInternals
  private readonly plans = new Map<bigint, DemoChatPlan>()
  private readonly made = new Map<bigint, DemoMadeThread>()
  private lastFreeId = 0n
  /** Seeded messages whose stored copy differs from the plan (edited, reacted to). */
  private readonly modified = new Map<bigint, Set<bigint>>()
  private readonly touched = new Set<bigint>()
  private pastMargin = 0
  private readonly unreadMemo = new Map<bigint, { readMaxId: bigint; version: number; count: number }>()
  private readonly versions = new Map<bigint, number>()
  private readonly dialogState = new Map<bigint, DemoDialogOverrides>()
  private readonly infos = new Map<bigint, DemoChatInfo>()
  private readonly added = new Map<bigint, Map<bigint, number>>()
  private readonly removed = new Map<bigint, Set<bigint>>()
  private readonly replaced = new Map<bigint, PlanChange>()
  /** Seeded chats deleted since. */
  private readonly dropped = new Set<bigint>()
  /** Reply threads by the chat whose messages they answer. */
  private readonly replyThreads = new Map<bigint, Set<bigint>>()
  /** What each reply thread's message was last told to show. */
  private readonly shownReplies = new Map<bigint, string>()
  readonly accountCalls: DemoAccountCalls
  readonly spaceCalls: DemoSpaceCalls
  readonly folderCalls: DemoFolderCalls
  readonly threadCalls: DemoThreadCalls
  /** Extras for a message being created right now, before its object exists. */
  private readonly pending = new Map<string, DemoExtras>()
  private readonly chatForUser = new Map<bigint, bigint>()
  private readonly userForChat = new Map<bigint, bigint>()
  private readonly random: SeededRandom
  private userSettings: UserSettings
  private settingsChanged = false
  private nextInteraction = 1n
  private readonly agentTurn: DemoAgentTurn
  readonly agentSettings: DemoAgentSettings
  /** The threads made for the agent, with what was chosen there. */
  private readonly agentThreads = new Map<bigint, AgentThreadContext>()

  constructor(account: DemoAccount, options: { now: () => number }) {
    super({ selfUserId: account.selfUserId, now: options.now })
    this.account = account
    const internals = this as unknown as Partial<ModelInternals>
    if (typeof internals.journal !== "function" || typeof internals.broadcast !== "function") {
      throw new Error("The demo server model needs ServerModel's journal and broadcast")
    }
    this.internals = {
      journal: internals.journal.bind(this) as ModelInternals["journal"],
      broadcast: internals.broadcast.bind(this),
    }
    this.transfers = new DemoTransfers(() => options.now() * 1_000)
    this.random = new SeededRandom(account.seed).fork("demo-server")
    this.agentTurn = new DemoAgentTurn({
      account,
      now: options.now,
      schedule: (delayMs, run) => this.schedule(delayMs, run),
      push: (updates) => this.push(updates, "hint"),
      question: (chatId) => {
        const messages = this.lazy(chatId)
        return messages?.idsBefore(undefined, 20).find((id) => {
          const message = this.storedMessage(chatId, id)
          return message?.fromId === account.agentUserId && extrasOf(message)?.actions?.rows.some((row) => row.actions.some((action) => action.actionId === "approve"))
        })
      },
      ended: (chatId) => this.agentSettings.worked(chatId),
    })
    this.agentSettings = new DemoAgentSettings({
      botUserId: account.agentUserId,
      now: options.now,
      isIn: (chatId) => this.userForChat.get(chatId) === account.agentUserId || this.isParticipant(chatId, account.agentUserId),
      bot: () => this.accountCalls.encode(account.agentUserId),
      push: (updates) => this.push(updates, "hint"),
      onChange: () => this.onChange?.({ kind: "user" }),
      setThread: (chatId, context) => {
        const chat = this.chatFor(chatId)
        if (!chat || !this.agentThreads.has(chatId)) return badRequest("agent")
        this.agentThreads.set(chatId, context)
        const live = this.internals.journal(`chat:${chatId}`, (seq, date) =>
          Update.create({ seq, date: BigInt(date), update: { oneofKind: "chatInfo", chatInfo: { chatId, agentContext: context } } }),
        )
        this.push([live], "durable")
        this.changed(chatId)
        return { result: { oneofKind: "updateChatInfo", updateChatInfo: { chat: this.encodeDemoChat(chat) } } }
      },
    })
    if (account.agentAtWork !== undefined) this.agentSettings.started.add(account.agentAtWork)
    for (const { chatId, modelId } of account.agentThreads ?? []) {
      this.agentThreads.set(chatId, { botUserId: account.agentUserId, ...(modelId ? { configuration: { modelId } } : {}) })
    }
    this.users.set(this.selfUserId, { id: this.selfUserId, firstName: (account.self ?? SELF_USER).firstName })
    for (const user of account.users) this.addUser(user.id, user.firstName)
    this.accountCalls = new DemoAccountCalls(this, account.self ?? SELF_USER)
    this.spaceCalls = new DemoSpaceCalls(this, account)
    this.folderCalls = new DemoFolderCalls(this, account.folders ?? [])
    this.threadCalls = new DemoThreadCalls(this)
    this.userSettings = UserSettings.create({
      notificationSettings: { mode: NotificationSettings_Mode.ALL, silent: false, disableDmNotifications: false, reactions: true },
      composeSettings: { replacePastedLinksWithTitles: true },
    })
    // A fresh replica starts below the user bucket's head, so its first sync
    // is the snapshot repair (getChats), as a new device's is.
    this.setBucketHead("user", 1, account.anchor)
  }

  /** Add one planned chat, lazily. */
  installChat(plan: DemoChatPlan) {
    const chat = this.addChat({
      id: plan.id,
      title: plan.title,
      ...(plan.spaceId != null ? { spaceId: plan.spaceId } : {}),
      participants: plan.participants,
      createdAt: (plan.count > 0 ? this.account.messageAt(plan, 1n)?.date : undefined) ?? BigInt(plan.lastDate),
    })
    if (plan.emoji) this.infos.set(plan.id, { emoji: plan.emoji })
    chat.messages = new DemoLazyMessages(
      plan.count,
      (id) => this.account.messageAt(plan, id),
      (id) => this.account.holeAt(plan, id),
    )
    chat.nextMessageId = BigInt(plan.count) + 1n
    if (plan.pins) chat.pins = plan.pins.slice()
    this.plans.set(plan.id, plan)
    if (plan.parent) this.replyThreads.set(plan.parent.chatId, (this.replyThreads.get(plan.parent.chatId) ?? new Set()).add(plan.id))
    if (plan.peerUserId != null) {
      this.chatForUser.set(plan.peerUserId, plan.id)
      this.userForChat.set(plan.id, plan.peerUserId)
    }
    this.setReadMaxId(plan.id, plan.readMaxId)
    this.setBucketHead(`chat:${plan.id}`, plan.count, plan.lastDate)
  }

  private installMade(id: bigint, made: DemoMadeThread) {
    const participants = made.participants.map(BigInt)
    const others = participants.filter((userId) => userId !== this.selfUserId)
    this.made.set(id, made)
    this.installChat({
      id,
      title: made.title,
      ...(made.spaceId != null ? { spaceId: BigInt(made.spaceId), isPublic: made.isPublic ?? false } : {}),
      ...(made.peerUserId != null ? { peerUserId: BigInt(made.peerUserId) } : {}),
      ...(made.parent ? { parent: { chatId: BigInt(made.parent[0]), messageId: BigInt(made.parent[1]) } } : {}),
      participants,
      // Somebody to write in it when a demo control asks for a message.
      others: others.length > 0 ? others : [this.account.users[0]!.id],
      count: 0,
      lastDate: made.date,
      gap: 60,
      readMaxId: 0n,
      pinned: false,
      archived: false,
      open: false,
      voice: 0,
      createdBy: this.selfUserId,
    })
  }

  /** From the clock, so that a session after this one gives out others: this one's stay on the device. */
  freeId() {
    const now = BigInt(this.now()) * 1_000n
    this.lastFreeId = now > this.lastFreeId ? now : this.lastFreeId + 1n
    return this.lastFreeId
  }

  /** The account makes a thread, on its own or as the reply thread of a message. */
  makeThread(options: { id?: bigint; title?: string; emoji?: string; spaceId?: bigint; isPublic?: boolean; participants: bigint[]; parent?: DemoChatPlan["parent"]; peerUserId?: bigint; dialog?: DemoDialogOverrides }) {
    const id = options.id ?? this.freeId()
    this.installMade(id, {
      title: options.title?.trim() ?? "",
      ...(options.spaceId != null ? { spaceId: String(options.spaceId), isPublic: options.isPublic ?? false } : {}),
      participants: Array.from(new Set([this.selfUserId, ...options.participants]), String),
      ...(options.peerUserId != null ? { peerUserId: String(options.peerUserId) } : {}),
      ...(options.parent ? { parent: [String(options.parent.chatId), String(options.parent.messageId)] } : {}),
      date: this.now(),
    })
    if (options.emoji) this.infos.set(id, { emoji: options.emoji })
    if (options.dialog) this.dialogState.set(id, options.dialog)
    this.changed(id, true)
    return this.requireDemoChat(id)
  }

  /** The first call that opens or writes a direct message makes it (`createUserChatAndDialog`), on top of the list. */
  private startDirectChat(input: RpcCall["input"]) {
    const peer = input.oneofKind === "getChat" ? input.getChat.peerId : input.oneofKind === "sendMessage" ? input.sendMessage.peerId : undefined
    const userId = peer?.type.oneofKind === "user" ? peer.type.user.userId : undefined
    if (userId == null || this.chatForUser.has(userId) || !this.demoUser(userId)) return
    this.startDirectChatWith(userId)
  }

  startDirectChatWith(userId: bigint) {
    return this.makeThread({ peerUserId: userId, participants: [userId], dialog: { open: true, order: this.nextOrder() } })
  }

  plan(chatId: bigint): DemoChatPlan | undefined {
    return this.plans.get(chatId)
  }

  /** The newest of each chat: the large account has hundreds of thousands, made when they are read. */
  protected override *accountMessages() {
    for (const chat of this.chats.values()) if (this.hasAccess(chat.id)) yield this.newestMessages(chat.id)
  }

  private *newestMessages(chatId: bigint) {
    const ids = this.lazy(chatId)?.idsBefore(undefined, SEARCHED_PER_CHAT) ?? Array.from(this.chats.get(chatId)!.messages.keys()).reverse()
    for (const id of ids) {
      const message = this.storedMessage(chatId, id)
      if (message) yield message
    }
  }

  lazy(chatId: bigint): DemoLazyMessages | undefined {
    const messages = this.chats.get(chatId)?.messages
    return messages instanceof DemoLazyMessages ? messages : undefined
  }

  /** Pinned messages of a chat, latest first. */
  pinnedMessageIds(chatId: bigint): bigint[] {
    return (this.chats.get(chatId)?.pins ?? []).slice()
  }

  /** A space's members now (the account included). */
  spaceMembersOf(spaceId: bigint | undefined): bigint[] {
    return spaceId == null ? [] : Array.from(this.spaceCalls.roster(spaceId).keys())
  }

  /** The chat of the direct message with this user. */
  directChat(userId: bigint): bigint | undefined {
    return this.chatForUser.get(userId)
  }

  /** Chats holding every message in memory (for status and tests). */
  materializedChats(): number {
    let count = 0
    for (const chat of this.chats.values()) {
      if (chat.messages instanceof DemoLazyMessages && chat.messages.materialized) count += 1
    }
    return count
  }

  // ---- Changes -------------------------------------------------------------

  /** Something of the account's changed that is no chat's. */
  noteChange() {
    this.onChange?.({ kind: "user" })
  }

  changed(chatId: bigint, user = false) {
    this.touched.add(chatId)
    this.versions.set(chatId, (this.versions.get(chatId) ?? 0) + 1)
    this.onChange?.({ kind: "chat", chatId })
    if (user) this.onChange?.({ kind: "user" })
    this.tellAnchor(chatId)
  }

  /** The message a reply thread answers shows how many replies there are, by whom and whether they are read. */
  private tellAnchor(chatId: bigint) {
    const plan = this.plans.get(chatId)
    if (!plan?.parent || plan.orphan) return
    const { replyCount, hasUnread, recentReplierUserIds } = this.repliesIn(chatId)
    const shown = `${replyCount} ${hasUnread} ${recentReplierUserIds.join()}`
    if (this.shownReplies.get(chatId) === shown) return
    this.shownReplies.set(chatId, shown)
    this.tellMessage(plan.parent.chatId, plan.parent.messageId)
  }

  private repliesIn(chatId: bigint): MessageReplies {
    const messages = this.lazy(chatId)
    const ids = messages?.idsBefore(undefined, Number.MAX_SAFE_INTEGER) ?? []
    const repliers = new Set<bigint>()
    for (const id of ids) {
      if (repliers.size === 3) break
      repliers.add(messages!.peek(id)!.fromId)
    }
    return {
      chatId,
      replyCount: ids.length,
      hasUnread: this.unreadCount(chatId) > 0 || this.dialogState.get(chatId)?.unreadMark === true,
      recentReplierUserIds: Array.from(repliers),
    }
  }

  private markModified(chatId: bigint, messageId: bigint) {
    if (messageId > BigInt(this.plans.get(chatId)?.count ?? 0)) return
    const set = this.modified.get(chatId) ?? new Set()
    set.add(messageId)
    this.modified.set(chatId, set)
  }

  override postMessage(options: Parameters<ServerModel["postMessage"]>[0]): ModelMessage {
    const message = super.postMessage(options)
    this.changed(options.chatId)
    const forAccount = this.threadCalls.noteMessage(message, this.pending.get(`${message.chatId}:${message.id}`))
    if (message.fromId !== this.selfUserId) this.surface(message.chatId, forAccount)
    return message
  }

  /** The chat of a message goes back to where the account sees it (`openRecipientDialogs`). */
  private surface(chatId: bigint, forAccount: boolean) {
    const plan = this.plans.get(chatId)
    const state = this.dialogState.get(chatId)
    const archived = state?.archived ?? plan?.archived
    const shown = (state?.open ?? plan?.open) && !state?.hidden && !archived
    const opens = !shown && (forAccount || plan?.peerUserId != null || state?.followMode === DialogFollowMode.FOLLOWING)
    if (opens) this.updateDialog(chatId, { open: true, hidden: false, archived: false, order: this.nextOrder() })
    else if (archived && !plan?.parent) this.updateDialog(chatId, { archived: false })
  }

  /**
   * Post a message with content (media, entities, a forward, bot blocks):
   * the content is in place before the message is journaled and pushed.
   */
  postWithContent(options: {
    chatId: bigint
    fromId: bigint
    text: string
    extras?: DemoExtras
    replyToMsgId?: bigint
  }): DemoModelMessage {
    const chat = this.requireDemoChat(options.chatId)
    const key = `${chat.id}:${chat.nextMessageId}`
    if (options.extras) this.pending.set(key, options.extras)
    try {
      const message = this.postMessage({
        chatId: options.chatId,
        fromId: options.fromId,
        text: options.text,
        ...(options.replyToMsgId != null ? { replyToMsgId: options.replyToMsgId } : {}),
      }) as DemoModelMessage
      if (options.extras) message.extras = options.extras
      return message
    } finally {
      this.pending.delete(key)
    }
  }

  override editMessage(chatId: bigint, messageId: bigint, text: string) {
    const live = super.editMessage(chatId, messageId, text)
    this.markModified(chatId, messageId)
    this.changed(chatId)
    return live
  }

  /** A bot writes its answers by editing them, so its messages do not say that they were (`suppressEditDate`). */
  protected override markEdited(message: ModelMessage) {
    if (this.demoUser(message.fromId)?.bot) delete message.editDate
    else super.markEdited(message)
  }

  override deleteMessages(chatId: bigint, messageIds: bigint[]) {
    const live = super.deleteMessages(chatId, messageIds)
    for (const id of messageIds) this.modified.get(chatId)?.delete(id)
    this.changed(chatId)
    this.threadCalls.forget(chatId, messageIds)
    return live
  }

  override addReaction(chatId: bigint, messageId: bigint, userId: bigint, emoji: string) {
    super.addReaction(chatId, messageId, userId, emoji)
    this.markModified(chatId, messageId)
    this.changed(chatId)
    this.threadCalls.noteReactions(chatId, messageId)
  }

  override removeReaction(chatId: bigint, messageId: bigint, userId: bigint, emoji: string) {
    super.removeReaction(chatId, messageId, userId, emoji)
    this.markModified(chatId, messageId)
    this.changed(chatId)
    this.threadCalls.noteReactions(chatId, messageId)
  }

  override acknowledge(...args: Parameters<ServerModel["acknowledge"]>) {
    const live = super.acknowledge(...args)
    if (live) {
      this.markModified(args[0], args[1])
      this.changed(args[0])
    }
    return live
  }

  override readOnOtherDevice(chatId: bigint, maxId: bigint) {
    super.readOnOtherDevice(chatId, maxId)
    this.changed(chatId, true)
  }

  /** Counted from the read boundary; a lazy chat is not materialized. */
  override unreadCount(chatId: bigint): number {
    const messages = this.lazy(chatId)
    if (!messages || messages.materialized) return super.unreadCount(chatId)
    const readMaxId = this.dialogs.get(chatId)?.readMaxId ?? 0n
    const version = this.versions.get(chatId) ?? 0
    const memo = this.unreadMemo.get(chatId)
    if (memo && memo.readMaxId === readMaxId && memo.version === version) return memo.count
    let count = 0
    let after = readMaxId
    while (true) {
      const ids = messages.idsAfter(after, 500)
      for (const id of ids) {
        if (messages.peek(id)?.fromId !== this.selfUserId) count += 1
      }
      if (ids.length < 500) break
      after = ids[ids.length - 1]!
    }
    this.unreadMemo.set(chatId, { readMaxId, version, count })
    return count
  }

  // ---- Server-side events (other people, other devices) ------------------------

  /** Another member (or the agent) starts or stops an action in a chat. Realtime only. */
  composeAction(chatId: bigint, userId: bigint, action: DemoComposeAction | null) {
    this.requireDemoChat(chatId)
    this.push(
      [
        Update.create({
          update: {
            oneofKind: "updateComposeAction",
            updateComposeAction: { userId, peerId: chatPeer(chatId), action: composeActionFor(action) },
          },
        }),
      ],
      "hint",
    )
  }

  /** Someone pins or unpins a message: a chat-bucket `pinnedMessages`. */
  override setPinned(chatId: bigint, messageId: bigint, pinned: boolean, exceptSession?: number): Update | undefined {
    const current = this.pinnedMessageIds(chatId)
    const next = pinned ? [messageId, ...current.filter((id) => id !== messageId)] : current.filter((id) => id !== messageId)
    if (next.length === current.length && next.every((id, index) => id === current[index])) return undefined
    this.chats.get(chatId)!.pins = next
    const ids = next.slice()
    const live = this.internals.journal(`chat:${chatId}`, (seq, date) =>
      Update.create({
        seq,
        date: BigInt(date),
        update: { oneofKind: "pinnedMessages", pinnedMessages: { peerId: chatPeer(chatId), messageIds: ids } },
      }),
    )
    this.push([live], "durable", exceptSession)
    this.changed(chatId)
    return live
  }

  /** Someone renames a thread, gives it an emoji (empty takes it away) or an auto-delete period (0 turns it off): a chat-bucket `chatInfo`. */
  setInfo(chatId: bigint, change: DemoChatInfo, exceptSession?: number): Update {
    this.infos.set(chatId, { ...this.infos.get(chatId), ...change })
    const live = this.internals.journal(`chat:${chatId}`, (seq, date) =>
      Update.create({ seq, date: BigInt(date), update: { oneofKind: "chatInfo", chatInfo: { chatId, ...change } } }),
    )
    this.push([live], "durable", exceptSession)
    this.changed(chatId)
    return live
  }

  /** Someone adds a person to a private thread: a chat-bucket `participantAdd`. */
  addParticipant(chatId: bigint, userId: bigint, exceptSession?: number) {
    const plan = this.requirePlan(chatId)
    if (plan.peerUserId != null || plan.isPublic) throw new Error("Only private threads have their own participants")
    if (!this.users.has(userId)) throw new Error(`No user ${userId}`)
    if (this.isParticipant(chatId, userId)) {
      return { participant: { userId, date: BigInt(this.participantDate(chatId, userId)) }, update: undefined }
    }
    const date = this.now()
    this.removed.get(chatId)?.delete(userId)
    if (!plan.participants.includes(userId)) {
      const added = this.added.get(chatId) ?? new Map()
      added.set(userId, date)
      this.added.set(chatId, added)
    }
    const participant = { userId, date: BigInt(date) }
    const live = this.internals.journal(`chat:${chatId}`, (seq, journalDate) =>
      Update.create({
        seq,
        date: BigInt(journalDate),
        update: { oneofKind: "participantAdd", participantAdd: { chatId, participant } },
      }),
    )
    this.push([live], "durable", exceptSession)
    this.changed(chatId)
    return { participant, update: live }
  }

  /** Someone removes a person from a private thread: a chat-bucket `participantDelete`. */
  removeParticipant(chatId: bigint, userId: bigint, exceptSession?: number): Update | undefined {
    const plan = this.requirePlan(chatId)
    if (plan.peerUserId != null || plan.isPublic) throw new Error("Only private threads have their own participants")
    if (!this.isParticipant(chatId, userId)) return undefined
    this.added.get(chatId)?.delete(userId)
    if (plan.participants.includes(userId)) {
      const removed = this.removed.get(chatId) ?? new Set()
      removed.add(userId)
      this.removed.set(chatId, removed)
    }
    const live = this.internals.journal(`chat:${chatId}`, (seq, date) =>
      Update.create({
        seq,
        date: BigInt(date),
        update: { oneofKind: "participantDelete", participantDelete: { chatId, userId } },
      }),
    )
    // The account itself is out: every device of it loses the thread.
    if (userId === this.selfUserId) this.push([this.record({ oneofKind: "userRemovedFromChat", userRemovedFromChat: { chatId } })], "durable")
    this.push([live], "durable", exceptSession)
    this.changed(chatId)
    return live
  }

  /**
   * The account changes a dialog on another device (or this one, through an
   * RPC): user-bucket records as the server writes them.
   */
  // For the folders, which tell of all their chats at once.
  has = (chatId: bigint): boolean => this.chats.has(chatId) && this.hasAccess(chatId)

  dialogOf(chatId: bigint): Dialog | undefined {
    const chat = this.chats.get(chatId)
    return chat && this.encodeDemoDialog(chat)
  }

  dialogOrders(match: (dialog: Dialog, chatId: bigint) => boolean, lane: "order" | "pinnedOrder" = "order"): string[] {
    return Array.from(this.chats.keys()).flatMap((id) => {
      const dialog = this.dialogOf(id)!
      return match(dialog, id) ? (dialog[lane] ?? []) : []
    })
  }

  chatsInFolder(folderId: bigint): bigint[] {
    const inside = Array.from(this.chats.keys()).flatMap((id) => {
      const dialog = this.dialogOf(id)!
      return dialog.folderId === folderId ? [{ id, order: dialog.order ?? "" }] : []
    })
    return inside.sort((left, right) => (left.order < right.order ? -1 : 1)).map(({ id }) => id)
  }

  /** Only sets it; `updateDialog` tells the other sessions too. */
  setDialog(chatId: bigint, change: DemoDialogOverrides) {
    this.dialogState.set(chatId, { ...this.dialogState.get(chatId), ...change })
    this.changed(chatId, true)
  }

  updateDialog(chatId: bigint, change: DemoDialogOverrides, exceptSession?: number): Update[] {
    const chat = this.requireDemoChat(chatId)
    const state = { ...this.dialogState.get(chatId), ...change }
    this.dialogState.set(chatId, state)
    if (change.notificationMode !== undefined) {
      const dialog = this.dialogs.get(chatId)
      if (dialog) {
        if (change.notificationMode == null) delete dialog.notificationMode
        else dialog.notificationMode = change.notificationMode as DialogNotificationSettings_Mode
      }
    }
    const peerId = chatPeer(chatId)
    const updates: Update[] = []
    const journal = (build: () => Update["update"]) => {
      const payload = build()
      updates.push(
        this.internals.journal("user", (seq, date) => Update.create({ seq, date: BigInt(date), update: payload })),
      )
    }
    const opens =
      change.pinned !== undefined || change.pinnedOrder !== undefined || change.open !== undefined || change.order !== undefined
    if (change.archived !== undefined && !opens) {
      journal(() => ({ oneofKind: "dialogArchived", dialogArchived: { peerId, archived: change.archived! } }))
    }
    if (change.unreadMark !== undefined) {
      journal(() => ({ oneofKind: "markAsUnread", markAsUnread: { peerId, unreadMark: change.unreadMark! } }))
    }
    if (change.notificationMode !== undefined) {
      const mode = change.notificationMode
      journal(() => ({
        oneofKind: "dialogNotificationSettings",
        dialogNotificationSettings: {
          peerId,
          ...(mode != null ? { notificationSettings: { mode: mode as DialogNotificationSettings_Mode } } : {}),
        },
      }))
    }
    if (change.followMode !== undefined) {
      const mode = change.followMode
      journal(() => ({
        oneofKind: "dialogFollowMode",
        dialogFollowMode: { peerId, ...(mode != null ? { followMode: mode as DialogFollowMode } : {}) },
      }))
    }
    if (change.translation !== undefined) {
      journal(() => ({ oneofKind: "dialogTranslation", dialogTranslation: { peerId, enabled: change.translation! } }))
    }
    if (opens) {
      // The open projection carries the dialog as it is now (`userChatOpen`), also that it left the archive.
      const open = { chat: this.encodeDemoChat(chat), dialog: this.encodeDemoDialog(chat) }
      journal(() => ({ oneofKind: "chatOpen", chatOpen: open }))
    }
    this.push(updates, "durable", exceptSession)
    this.changed(chatId, true)
    return updates
  }

  // ---- Output decoration -----------------------------------------------------------

  /** Live pushes carry demo content and direct-message peers like results do. */
  override connect(sink: (push: ModelPush) => void): ModelSession {
    return super.connect((push) => sink({ ...push, updates: this.decorateUpdates(push.updates) }))
  }

  /** A record of the account's own journal. */
  record(update: Update["update"]): Update {
    return this.internals.journal("user", (seq, date) => Update.create({ seq, date: BigInt(date), update }))
  }

  recordInSpace(spaceId: bigint, update: Update["update"]): Update {
    return this.internals.journal(`space:${spaceId}`, (seq, date) => Update.create({ seq, date: BigInt(date), update }))
  }

  /** A record of a chat's journal; a function is asked again when the record is served. */
  recordInChat(chatId: bigint, update: Update["update"] | (() => Update["update"])): Update {
    return this.internals.journal(`chat:${chatId}`, (seq, date) =>
      Update.create({ seq, date: BigInt(date), update: typeof update === "function" ? update() : update }),
    )
  }

  /** Something about a chat changed for everybody in it. */
  tellChat(chatId: bigint, update: Update["update"], exceptSession?: number) {
    this.push([this.recordInChat(chatId, update)], "durable", exceptSession)
    this.changed(chatId, true)
  }

  /** What a message shows changed (its thread): an edit for everybody. */
  tellMessage(chatId: bigint, messageId: bigint) {
    if (!this.storedMessage(chatId, messageId)) return
    this.journalMessage("editMessage", chatId, messageId, () => undefined)
    this.changed(chatId)
  }

  push(updates: Update[], kind: ModelPush["kind"], exceptSession?: number) {
    if (updates.length === 0) return
    this.internals.broadcast({ updates, kind }, exceptSession)
  }

  storedMessage(chatId: bigint, messageId: bigint): DemoModelMessage | undefined {
    const messages = this.chats.get(chatId)?.messages
    if (!messages) return undefined
    return (messages instanceof DemoLazyMessages ? messages.peek(messageId) : messages.get(messageId)) as
      | DemoModelMessage
      | undefined
  }

  /** A wire message with the demo content of the stored one. */
  decorateMessage(message: Message): Message {
    const stored = this.storedMessage(message.chatId, message.id)
    const extras = extrasOf(stored) ?? this.pending.get(`${message.chatId}:${message.id}`)
    const thread = this.replyThreads.has(message.chatId) && this.repliesTo(message.chatId).find((plan) => plan.parent?.messageId === message.id)
    if (!extras && !thread) return message
    return {
      ...message,
      ...(extras ? encodeExtras(extras, message.chatId, message.id, message.date) : {}),
      ...(thread ? { replies: this.repliesIn(thread.id) } : {}),
    }
  }

  encodeDemoMessage(message: ModelMessage): Message {
    return this.decorateMessage(encodeMessage(message, this.selfUserId))
  }

  private decorateUpdates(updates: Update[]): Update[] {
    const decorated = updates.map((update) => {
      const value = update.update
      if (value.oneofKind === "newMessage" && value.newMessage.message) {
        return { ...update, update: { ...value, newMessage: { message: this.decorateMessage(value.newMessage.message) } } }
      }
      if (value.oneofKind === "editMessage" && value.editMessage.message) {
        return { ...update, update: { ...value, editMessage: { message: this.decorateMessage(value.editMessage.message) } } }
      }
      return update
    })
    return this.userForChat.size > 0 ? chatPeersToUsers(decorated, this.userForChat) : decorated
  }

  private decorateResult(result: RpcResult["result"]): RpcResult["result"] {
    if (result.oneofKind === "getUpdates") {
      const page = result.getUpdates
      const sidecars = page.sidecars
      const chatIds = new Set<bigint>()
      for (const chat of sidecars?.chats ?? []) chatIds.add(chat.id)
      // The server sends the dialogs a user-bucket page names, as they are now.
      for (const update of page.updates) {
        const value = update.update
        const peer =
          value.oneofKind === "dialogArchived"
            ? value.dialogArchived.peerId
            : value.oneofKind === "markAsUnread"
              ? value.markAsUnread.peerId
              : value.oneofKind === "dialogNotificationSettings"
                ? value.dialogNotificationSettings.peerId
                : value.oneofKind === "dialogFollowMode"
                  ? value.dialogFollowMode.peerId
                  : value.oneofKind === "updateReadMaxId"
                    ? value.updateReadMaxId.peerId
                    : undefined
        if (peer?.type.oneofKind === "chat") chatIds.add(peer.type.chat.chatId)
      }
      const chats = Array.from(chatIds).flatMap((id) => this.chatFor(id) ?? [])
      const userIds = new Set((sidecars?.users ?? []).map((user) => user.id))
      for (const id of chatIds) {
        const peer = this.userForChat.get(id)
        if (peer != null) userIds.add(peer)
      }
      const decorated = {
        ...page,
        updates: this.decorateUpdates(page.updates),
        ...(sidecars || chats.length > 0
          ? {
              sidecars: {
                users: Array.from(userIds).flatMap((id) => this.encodeDemoUserOrEmpty(id)),
                chats: chats.map((chat) => this.encodeDemoChat(chat)),
                dialogs: chats.map((chat) => this.encodeDemoDialog(chat)),
                spaces: [],
                userGroups: [],
              },
            }
          : {}),
      }
      return chatPeersToUsers({ oneofKind: "getUpdates", getUpdates: decorated }, this.userForChat)
    }
    const payload = (result as { [key: string]: unknown })[result.oneofKind ?? ""] as { updates?: unknown } | undefined
    if (payload && Array.isArray(payload.updates)) {
      const next = { ...payload, updates: this.decorateUpdates(payload.updates as Update[]) }
      return chatPeersToUsers({ ...result, [result.oneofKind!]: next } as RpcResult["result"], this.userForChat)
    }
    return this.userForChat.size > 0 ? chatPeersToUsers(result, this.userForChat) : result
  }

  // ---- Encoders ------------------------------------------------------------------

  demoUser(id: bigint): DemoUser | undefined {
    return this.accountCalls.user(id)
  }

  encodeDemoUser(id: bigint): User | undefined {
    return this.accountCalls.encode(id)
  }

  private encodeDemoUserOrEmpty(id: bigint): User[] {
    const user = this.encodeDemoUser(id)
    return user ? [user] : []
  }

  latest(chat: ModelChat): ModelMessage | undefined {
    const messages = chat.messages
    if (messages instanceof DemoLazyMessages) return messages.latest()
    let latest: ModelMessage | undefined
    for (const message of messages.values()) {
      if (!latest || message.id > latest.id) latest = message
    }
    return latest
  }

  titleOf(chat: ModelChat): string {
    return this.infos.get(chat.id)?.title ?? chat.title
  }

  encodeDemoChat(chat: ModelChat): Chat {
    const latest = this.latest(chat)
    const plan = this.plans.get(chat.id)
    const peerUserId = this.userForChat.get(chat.id)
    const info = this.infos.get(chat.id)
    return {
      id: chat.id,
      title: this.titleOf(chat),
      ...(info?.emoji ? { emoji: info.emoji } : {}),
      ...(info?.autoDeletePeriod ? { autoDeletePeriod: info.autoDeletePeriod } : {}),
      peerId: peerUserId != null ? userPeer(peerUserId) : chatPeer(chat.id),
      ...(chat.spaceId != null ? { spaceId: chat.spaceId } : {}),
      ...(plan?.isPublic != null ? { isPublic: plan.isPublic } : {}),
      ...(plan?.parent ? { parentChatId: plan.parent.chatId, ...(plan.orphan ? {} : { parentMessageId: plan.parent.messageId }) } : {}),
      ...(plan?.createdBy != null ? { createdBy: plan.createdBy } : {}),
      ...(this.agentThreads.has(chat.id) ? { agentContext: this.agentThreads.get(chat.id)! } : {}),
      ...(latest ? { lastMsgId: latest.id } : {}),
      date: chat.createdAt,
      // The server encodes a chat with its bucket's current sequence (`encodeChat.ts`).
      seq: this.bucketSeq(`chat:${chat.id}`),
    }
  }

  /** The dialog with the sidebar fields the server always sends. */
  encodeDemoDialog(chat: ModelChat): Dialog {
    const dialog = this.dialogs.get(chat.id) ?? { chatId: chat.id, readMaxId: 0n }
    const plan = this.plans.get(chat.id)
    const state = this.dialogState.get(chat.id) ?? {}
    const peerUserId = this.userForChat.get(chat.id)
    const pinnedOrder = state.pinnedOrder === undefined ? plan?.pinnedOrder : (state.pinnedOrder ?? undefined)
    const order = state.order === undefined ? plan?.order : (state.order ?? undefined)
    const folderId = state.folderId === undefined ? plan?.folderId : state.folderId === null ? undefined : BigInt(state.folderId)
    return {
      ...encodeDialog(chat, dialog, this.unreadCount(chat.id)),
      ...(peerUserId != null ? { peer: userPeer(peerUserId) } : {}),
      pinned: state.pinned ?? plan?.pinned ?? false,
      archived: state.archived ?? plan?.archived ?? false,
      // Of a thread made here the server does not say: the client that made it puts it in the list.
      open: state.open ?? (this.made.has(chat.id) ? undefined : (plan?.open ?? true)),
      sidebarVisible: !state.hidden,
      ...(state.hidden ? { chatListHidden: true } : {}),
      unreadMark: state.unreadMark ?? false,
      ...this.threadCalls.counts(chat.id),
      ...(state.translation != null ? { translationEnabled: state.translation } : {}),
      ...(order ? { order } : {}),
      ...(pinnedOrder ? { pinnedOrder } : {}),
      ...(folderId != null ? { folderId } : {}),
      ...(state.followMode != null ? { followMode: state.followMode as DialogFollowMode } : {}),
    }
  }

  protected override accountThreads() {
    return Array.from(this.chats.values())
      .filter((chat) => this.hasAccess(chat.id) && !this.userForChat.has(chat.id))
      .map((chat) => ({
        chat: this.encodeDemoChat(chat),
        dialog: this.encodeDemoDialog(chat),
        participants: this.participantsOf(chat.id).map(({ userId }) => userId),
        activity: this.latest(chat)?.date ?? chat.createdAt,
      }))
  }

  // ---- Membership --------------------------------------------------------------------

  private isParticipant(chatId: bigint, userId: bigint) {
    return this.participantsOf(chatId).some((participant) => participant.userId === userId)
  }

  private participantDate(chatId: bigint, userId: bigint) {
    return this.participantsOf(chatId).find((participant) => participant.userId === userId)?.date ?? 0
  }

  /** Who is in a chat now: both people of a direct message, a public thread's space, or a thread's list. */
  participantsOf(chatId: bigint): Array<{ userId: bigint; date: number }> {
    const plan = this.requirePlan(chatId)
    const base = this.account.anchor - 200 * 24 * 60 * 60
    if (plan.isPublic && plan.spaceId != null) {
      return Array.from(this.spaceCalls.roster(plan.spaceId).values())
        .filter((member) => !member.limited)
        .map((member) => ({ userId: member.userId, date: member.date }))
    }
    const removed = this.removed.get(chatId)
    const list = plan.participants
      .filter((userId) => !removed?.has(userId))
      .map((userId) => ({ userId, date: base }))
    for (const [userId, date] of this.added.get(chatId) ?? []) {
      if (!list.some((entry) => entry.userId === userId)) list.push({ userId, date })
    }
    return list
  }

  /** The account sees a chat of a space while it is in the space, and a private thread while it is in the thread. */
  override hasAccess(chatId: bigint): boolean {
    const plan = this.plans.get(chatId)
    if (!this.chats.has(chatId)) return false
    // Added to the model itself, by a test: the base model's rules hold.
    if (!plan) return true
    if (plan.spaceId != null && !this.spaces.has(plan.spaceId)) return false
    return plan.isPublic === true || !this.removed.get(chatId)?.has(this.selfUserId)
  }

  /** The chat a request names, if the account may ask about it. */
  chatOf(peer: InputPeer | undefined): ModelChat | undefined {
    return this.chatFor(inputPeerChatId(peer))
  }

  reachablePlan(chatId: bigint): DemoChatPlan | undefined {
    return this.hasAccess(chatId) ? this.plans.get(chatId) : undefined
  }

  /** Every chat of a space, whoever may see it. */
  plansOfSpace(spaceId: bigint): DemoChatPlan[] {
    return Array.from(this.plans.values()).filter((plan) => plan.spaceId === spaceId)
  }

  /** The chats of a space the account sees, without the threads that answer their messages. */
  chatsOfSpace(spaceId: bigint): bigint[] {
    return this.plansOfSpace(spaceId).flatMap((plan) => (!plan.parent && this.hasAccess(plan.id) ? [plan.id] : []))
  }

  hasTitle(spaceId: bigint, title: string): boolean {
    const name = title.trim().toLowerCase()
    return name !== "" && this.plansOfSpace(spaceId).some((plan) => this.titleOf(this.requireDemoChat(plan.id)).toLowerCase() === name)
  }

  /** The threads that answer messages of a chat. */
  repliesTo(chatId: bigint): DemoChatPlan[] {
    return Array.from(this.replyThreads.get(chatId) ?? []).flatMap((id) => {
      const plan = this.plans.get(id)
      return plan && !plan.orphan ? [plan] : []
    })
  }

  /** A chat is in another place, or seen by others, from here on. */
  replace(chatId: bigint, change: PlanChange) {
    this.replaced.set(chatId, { ...this.replaced.get(chatId), ...change })
    const plan = { ...this.requirePlan(chatId), ...change }
    if (change.participants) {
      plan.others = change.participants.filter((userId) => userId !== this.selfUserId)
      if (plan.others.length === 0) plan.others = this.requirePlan(chatId).others
      this.added.delete(chatId)
      this.removed.delete(chatId)
    }
    this.plans.set(chatId, plan)
    const chat = this.requireDemoChat(chatId)
    if (plan.spaceId == null) delete chat.spaceId
    else chat.spaceId = plan.spaceId
    this.changed(chatId, true)
  }

  /** A chat is gone for good. */
  dropChat(chatId: bigint) {
    const peerUserId = this.userForChat.get(chatId)
    if (peerUserId != null) this.chatForUser.delete(peerUserId)
    this.replyThreads.get(this.plans.get(chatId)?.parent?.chatId ?? 0n)?.delete(chatId)
    const kept = [this.chats, this.dialogs, this.plans, this.made, this.dialogState, this.infos, this.added, this.removed, this.replaced, this.modified, this.userForChat, this.replyThreads, this.shownReplies]
    for (const map of kept) map.delete(chatId)
    this.touched.delete(chatId)
    this.dropped.add(chatId)
    this.noteChange()
  }

  /** Messages of a chat, or those from before a date, are gone. Answers with which. */
  clearMessages(chatId: bigint, beforeDate?: bigint): ReadonlySet<bigint> {
    const chat = this.requireDemoChat(chatId)
    const messages = this.lazy(chatId)!
    const cleared = new Set(messages.idsBefore(undefined, Infinity).filter((id) => beforeDate == null || messages.peek(id)!.date < beforeDate))
    for (const id of cleared) {
      messages.delete(id)
      this.modified.get(chatId)?.delete(id)
    }
    if (chat.pins) chat.pins = chat.pins.filter((id) => !cleared.has(id))
    return cleared
  }

  /** Somebody left a space, and with it its private threads. */
  leaveThreadsOf(spaceId: bigint, userId: bigint) {
    for (const plan of this.plansOfSpace(spaceId)) {
      if (plan.isPublic || !this.isParticipant(plan.id, userId)) continue
      this.added.get(plan.id)?.delete(userId)
      if (plan.participants.includes(userId)) this.removed.set(plan.id, (this.removed.get(plan.id) ?? new Set()).add(userId))
      this.changed(plan.id)
    }
  }

  // ---- RPC -------------------------------------------------------------------------

  override handleRpc(sessionId: number, method: Method, input: RpcCall["input"]): RpcOutcome {
    this.startDirectChat(input)
    const normalized = this.chatForUser.size > 0 ? inputPeersToChats(input, this.chatForUser) : input
    let outcome: RpcOutcome | undefined
    try {
      outcome = this.dispatchDemo(sessionId, normalized)
    } catch (error) {
      outcome =
        error instanceof DemoTransferError
          ? fail(error.code, error.message)
          : fail(RpcError_Code.BAD_REQUEST, error instanceof Error ? error.message : String(error))
    }
    if (outcome) {
      this.rpcLog.push({ session: sessionId, method, ok: "result" in outcome })
    } else {
      outcome = super.handleRpc(sessionId, method, normalized)
    }
    return "result" in outcome ? { result: this.decorateResult(outcome.result) } : outcome
  }

  /** The RPCs the demo answers itself; undefined hands the call to `ServerModel`. */
  private dispatchDemo(sessionId: number, input: RpcCall["input"]): RpcOutcome | undefined {
    if (input.oneofKind && TRANSFER_KINDS.has(input.oneofKind)) return this.transfer(input)
    const answered =
      this.accountCalls.answer(sessionId, input) ??
      this.spaceCalls.answer(sessionId, input) ??
      this.folderCalls.answer(sessionId, input) ??
      this.threadCalls.answer(sessionId, input)
    if (answered) return answered
    switch (input.oneofKind) {
      case "getChats":
        return this.demoChats()
      case "getChat": {
        const chat = this.chatFor(inputPeerChatId(input.getChat.peerId))
        if (!chat) {
          return input.getChat.peerId?.type.oneofKind === "user"
            ? fail(RpcError_Code.USER_ID_INVALID, "user")
            : fail(RpcError_Code.PEER_ID_INVALID, "peer")
        }
        const peerUserId = this.userForChat.get(chat.id)
        return {
          result: {
            oneofKind: "getChat",
            getChat: {
              chat: this.encodeDemoChat(chat),
              dialog: this.encodeDemoDialog(chat),
              pinnedMessageIds: this.pinnedMessageIds(chat.id),
              messages: [],
              ...(peerUserId != null ? { user: this.encodeDemoUser(peerUserId) } : {}),
            },
          },
        }
      }
      case "getChatHistory":
        return this.demoHistory(input.getChatHistory)
      case "getMessages": {
        const chat = this.chatFor(inputPeerChatId(input.getMessages.peerId))
        if (!chat) return fail(RpcError_Code.PEER_ID_INVALID, "peer")
        const found = input.getMessages.messageIds.flatMap((id) => this.storedMessage(chat.id, id) ?? [])
        const messages = found.map((message) => this.encodeDemoMessage(message))
        return {
          result: {
            oneofKind: "getMessages",
            getMessages: { messages, messageAcks: this.messageAcks(found), seq: BigInt(this.bucketSeq(`chat:${chat.id}`)) },
          },
        }
      }
      case "sendMessage":
        return this.sendWithContent(sessionId, input)
      case "readMessages":
        return this.demoRead(sessionId, input)
      case "editMessage": {
        const { messageId, text } = input.editMessage
        const chat = this.chatFor(inputPeerChatId(input.editMessage.peerId))
        if (!chat) return fail(RpcError_Code.PEER_ID_INVALID, "peer")
        const message = this.storedMessage(chat.id, messageId)
        if (!message) return fail(RpcError_Code.MESSAGE_ID_INVALID, "message")
        if (message.fromId !== this.selfUserId) return badRequest("not your message")
        const own = this.lazy(chat.id)?.get(messageId) ?? message
        const entities = input.editMessage.entities?.entities
        ;(own as DemoModelMessage).extras = { ...extrasOf(own), entities: entities ?? [] }
        if (!entities || entities.length === 0) delete (own as DemoModelMessage).extras!.entities
        const update = this.journalMessage("editMessage", chat.id, messageId, () => {
          own.text = text
          own.editDate = BigInt(this.now())
        }, sessionId)
        this.markModified(chat.id, messageId)
        this.changed(chat.id)
        return { result: { oneofKind: "editMessage", editMessage: { updates: [update] } } }
      }
      case "deleteMessageAttachment":
      case "addSpaceUrlPreviewExclusion": {
        const request = input.oneofKind === "deleteMessageAttachment" ? input.deleteMessageAttachment : input.addSpaceUrlPreviewExclusion
        const chatId = inputPeerChatId(request.peerId) ?? 0n
        const messageId = request.messageId ?? 0n
        const message = this.lazy(chatId)?.get(messageId) ?? this.storedMessage(chatId, messageId)
        const outcome =
          input.oneofKind === "deleteMessageAttachment"
            ? removeLinkPreview(message, input.deleteMessageAttachment, this.selfUserId)
            : excludeLinkPreviews(message, input.addSpaceUrlPreviewExclusion)
        if ("result" in outcome) {
          this.markModified(chatId, messageId)
          this.changed(chatId)
        }
        return outcome
      }
      case "deleteMessages": {
        const chat = this.chatFor(inputPeerChatId(input.deleteMessages.peerId))
        if (!chat) return fail(RpcError_Code.PEER_ID_INVALID, "peer")
        const ids = input.deleteMessages.messageIds.filter((id) => chat.messages.has(id))
        if (ids.length === 0) {
          return { result: { oneofKind: "deleteMessages", deleteMessages: { updates: [] } } }
        }
        for (const id of ids) chat.messages.delete(id)
        for (const id of ids) this.modified.get(chat.id)?.delete(id)
        const live = this.internals.journal(`chat:${chat.id}`, (seq, date) =>
          Update.create({
            seq,
            date: BigInt(date),
            update: { oneofKind: "deleteMessages", deleteMessages: { messageIds: ids, peerId: chatPeer(chat.id) } },
          }),
        )
        this.push([live], "durable", sessionId)
        if (chat.pins) chat.pins = chat.pins.filter((id) => !ids.includes(id))
        this.changed(chat.id)
        this.threadCalls.forget(chat.id, ids)
        return { result: { oneofKind: "deleteMessages", deleteMessages: { updates: [live] } } }
      }
      case "addReaction":
      case "deleteReaction": {
        const value = input.oneofKind === "addReaction" ? input.addReaction : input.deleteReaction
        const chat = this.chatFor(inputPeerChatId(value.peerId))
        if (!chat) return fail(RpcError_Code.PEER_ID_INVALID, "peer")
        if (!chat.messages.has(value.messageId)) return fail(RpcError_Code.MESSAGE_ID_INVALID, "message")
        const date = BigInt(this.now())
        if (input.oneofKind === "addReaction") {
          this.addReaction(chat.id, value.messageId, this.selfUserId, value.emoji)
          const update = Update.create({
            update: {
              oneofKind: "updateReaction",
              updateReaction: {
                reaction: { emoji: value.emoji, userId: this.selfUserId, messageId: value.messageId, chatId: chat.id, date },
              },
            },
          })
          return { result: { oneofKind: "addReaction", addReaction: { updates: [update] } } }
        }
        this.removeReaction(chat.id, value.messageId, this.selfUserId, value.emoji)
        const update = Update.create({
          update: {
            oneofKind: "deleteReaction",
            deleteReaction: { emoji: value.emoji, chatId: chat.id, messageId: value.messageId, userId: this.selfUserId },
          },
        })
        return { result: { oneofKind: "deleteReaction", deleteReaction: { updates: [update] } } }
      }
      case "forwardMessages": {
        const from = this.chatFor(inputPeerChatId(input.forwardMessages.fromPeerId))
        const to = this.chatFor(inputPeerChatId(input.forwardMessages.toPeerId))
        if (!from || !to) return fail(RpcError_Code.PEER_ID_INVALID, "peer")
        const header = input.forwardMessages.shareForwardHeader !== false
        const updates: Update[] = []
        for (const id of input.forwardMessages.messageIds.slice().sort(ascending)) {
          const source = this.storedMessage(from.id, id)
          if (!source) continue
          const sourceExtras = extrasOf(source)
          const extras: DemoExtras = {
            ...(sourceExtras?.media ? { media: sourceExtras.media } : {}),
            ...(sourceExtras?.entities ? { entities: sourceExtras.entities } : {}),
            ...(header
              ? { fwdFrom: { fromPeerId: chatPeer(from.id), fromId: source.fromId, fromMessageId: source.id } }
              : {}),
          }
          const message = this.postWithContent({ chatId: to.id, fromId: this.selfUserId, text: source.text, extras })
          updates.push(
            Update.create({
              update: { oneofKind: "newMessage", newMessage: { message: this.encodeDemoMessage(message) } },
            }),
          )
        }
        return { result: { oneofKind: "forwardMessages", forwardMessages: { updates } } }
      }
      case "pinMessage": {
        const chat = this.chatFor(inputPeerChatId(input.pinMessage.peerId))
        if (!chat) return fail(RpcError_Code.PEER_ID_INVALID, "peer")
        if (!chat.messages.has(input.pinMessage.messageId)) return fail(RpcError_Code.MESSAGE_ID_INVALID, "message")
        const update = this.setPinned(chat.id, input.pinMessage.messageId, !input.pinMessage.unpin, sessionId)
        return { result: { oneofKind: "pinMessage", pinMessage: { updates: update ? [update] : [] } } }
      }
      case "updateChatInfo": {
        const { chatId, title, emoji, agentContext } = input.updateChatInfo
        if (agentContext) return this.agentSettings.handle(input)
        const chat = this.chatFor(chatId)
        if (!chat || this.userForChat.has(chatId)) return fail(RpcError_Code.CHAT_ID_INVALID, "chat")
        this.setInfo(chatId, { ...(title !== undefined ? { title } : {}), ...(emoji !== undefined ? { emoji } : {}) }, sessionId)
        return { result: { oneofKind: "updateChatInfo", updateChatInfo: { chat: this.encodeDemoChat(chat) } } }
      }
      case "reserveChatIds": {
        const expiresAt = BigInt(this.now() + 7 * 24 * 60 * 60)
        const reservations = Array.from({ length: Math.min(input.reserveChatIds.count, 20) }, () => ({ chatId: this.freeId(), expiresAt }))
        return { result: { oneofKind: "reserveChatIds", reserveChatIds: { reservations } } }
      }
      case "createChat": {
        const { title, placeholderTitle, emoji, spaceId, isPublic, participants, reservedChatId } = input.createChat
        if (reservedChatId != null && this.chats.has(reservedChatId)) return badRequest("reservation")
        if (spaceId != null) {
          if (!this.spaces.has(spaceId)) return fail(RpcError_Code.SPACE_ID_INVALID, "Space ID is invalid")
          const roster = this.spaceCalls.roster(spaceId)
          if (!participants.every((entry) => entry.userId == null || roster.has(entry.userId))) return fail(RpcError_Code.USER_ID_INVALID, "User ID is invalid")
          if (title && this.hasTitle(spaceId, title)) return badRequest("A thread with that name already exists")
        }
        const chat = this.makeThread({
          ...(reservedChatId != null ? { id: reservedChatId } : {}),
          ...((title ?? placeholderTitle) ? { title: title ?? placeholderTitle } : {}),
          ...(emoji ? { emoji } : {}),
          ...(spaceId != null ? { spaceId, isPublic } : {}),
          participants: participants.flatMap((entry) => entry.userId ?? []),
        })
        for (const { groupId } of participants) {
          const group = groupId != null ? this.spaceCalls.group(groupId) : undefined
          if (group && group.spaceId === spaceId) this.spaceCalls.setGroupInThread(group, chat.id, this.now())
        }
        return { result: { oneofKind: "createChat", createChat: { chat: this.encodeDemoChat(chat), dialog: this.encodeDemoDialog(chat) } } }
      }
      case "createSubthread": {
        const { parentChatId, parentMessageId, title, emoji, participants, reservedChatId } = input.createSubthread
        const parent = this.chatFor(parentChatId)
        const message = parentMessageId != null ? this.storedMessage(parentChatId, parentMessageId) : undefined
        if (!parent) return fail(RpcError_Code.CHAT_ID_INVALID, "chat")
        if (!message) return fail(RpcError_Code.MESSAGE_ID_INVALID, "message")
        const existing = this.repliesTo(parentChatId).find((plan) => plan.parent?.messageId === message.id)
        if (!existing && reservedChatId != null && this.chats.has(reservedChatId)) return badRequest("reservation")
        const chat = existing
          ? this.requireDemoChat(existing.id)
          : this.makeThread({
              // The server names it after the message (`buildDefaultReplyThreadTitle`).
              ...(reservedChatId != null ? { id: reservedChatId } : {}),
              title: title || Array.from(message.text.trim().replace(/\s+/g, " ")).slice(0, 60).join("").trim() || "Message",
              ...(emoji ? { emoji } : {}),
              ...(parent.spaceId != null ? { spaceId: parent.spaceId, isPublic: this.plans.get(parent.id)?.isPublic ?? false } : {}),
              participants: [...parent.participants, ...participants.flatMap((entry) => entry.userId ?? [])],
              parent: { chatId: parentChatId, messageId: message.id },
              // Its message leads to it, not a list, and its maker follows it (`autoFollowCreatedReplyThread`).
              dialog: { hidden: true, followMode: DialogFollowMode.FOLLOWING },
            })
        return {
          result: {
            oneofKind: "createSubthread",
            createSubthread: { chat: this.encodeDemoChat(chat), dialog: this.encodeDemoDialog(chat), anchorMessage: this.encodeDemoMessage(message) },
          },
        }
      }
      case "updateDialogArchived": {
        const chat = this.chatFor(inputPeerChatId(input.updateDialogArchived.peerId))
        if (!chat) return fail(RpcError_Code.PEER_ID_INVALID, "peer")
        const updates = this.updateDialog(chat.id, { archived: input.updateDialogArchived.archived }, sessionId)
        return { result: { oneofKind: "updateDialogArchived", updateDialogArchived: { updates: unsequenced(updates) } } }
      }
      case "markAsUnread": {
        const chat = this.chatFor(inputPeerChatId(input.markAsUnread.peerId))
        if (!chat) return fail(RpcError_Code.PEER_ID_INVALID, "peer")
        const already = this.dialogState.get(chat.id)?.unreadMark === true
        const updates = already ? [] : this.updateDialog(chat.id, { unreadMark: true }, sessionId)
        return { result: { oneofKind: "markAsUnread", markAsUnread: { updates: unsequenced(updates) } } }
      }
      case "updateDialogNotificationSettings": {
        const chat = this.chatFor(inputPeerChatId(input.updateDialogNotificationSettings.peerId))
        if (!chat) return fail(RpcError_Code.PEER_ID_INVALID, "peer")
        const mode = input.updateDialogNotificationSettings.notificationSettings?.mode
        const updates = this.updateDialog(chat.id, { notificationMode: mode ?? null }, sessionId)
        return {
          result: {
            oneofKind: "updateDialogNotificationSettings",
            updateDialogNotificationSettings: { updates: unsequenced(updates) },
          },
        }
      }
      case "updateDialogFollowMode": {
        const chat = this.chatFor(inputPeerChatId(input.updateDialogFollowMode.peerId))
        if (!chat) return fail(RpcError_Code.PEER_ID_INVALID, "peer")
        const mode = input.updateDialogFollowMode.followMode
        const updates = this.updateDialog(chat.id, { followMode: mode ?? null }, sessionId)
        return {
          result: { oneofKind: "updateDialogFollowMode", updateDialogFollowMode: { updates: unsequenced(updates) } },
        }
      }
      case "updateDialogOrder":
      case "updateDialogOpen":
      case "showInChatList": {
        const peerId =
          input.oneofKind === "updateDialogOrder"
            ? input.updateDialogOrder.peerId
            : input.oneofKind === "updateDialogOpen"
              ? input.updateDialogOpen.peerId
              : input.showInChatList.peerId
        const chat = this.chatFor(inputPeerChatId(peerId))
        if (!chat) return fail(RpcError_Code.PEER_ID_INVALID, "peer")
        const change: DemoDialogOverrides = {}
        if (input.oneofKind === "updateDialogOrder") {
          const value = input.updateDialogOrder
          if (value.pinned != null) {
            change.pinned = value.pinned
            if (value.pinned) change.pinnedOrder = value.pinnedOrder ?? this.nextPinnedOrder()
            else change.pinnedOrder = null
          } else if (value.pinnedOrder != null) {
            change.pinnedOrder = value.pinnedOrder
          }
          if (value.order != null) change.order = value.order
          if (value.pinned === true || (value.pinned === false && value.order != null)) {
            change.open = true
            change.archived = false
            change.hidden = false
          }
          if (value.pinned === true) change.folderId = null
        } else if (input.oneofKind === "updateDialogOpen") {
          change.open = input.updateDialogOpen.open
          if (!input.updateDialogOpen.open) change.folderId = null
          else {
            change.order = input.updateDialogOpen.order ?? this.nextOrder()
            change.archived = false
          }
        } else {
          change.hidden = false
          change.open = true
          change.order = this.encodeDemoDialog(chat).order ?? this.nextOrder()
        }
        const destination = input.oneofKind === "updateDialogOrder" ? input.updateDialogOrder.destination?.destination : undefined
        if (destination?.oneofKind) {
          const folderId = destination.oneofKind === "folderId" ? destination.folderId : undefined
          if (!this.folderCalls.place(chat.id, folderId, change, sessionId)) return badRequest("folder")
        } else this.updateDialog(chat.id, change, sessionId)
        const peerUserId = this.userForChat.get(chat.id)
        const response = {
          chat: this.encodeDemoChat(chat),
          dialog: this.encodeDemoDialog(chat),
          ...(peerUserId != null && input.oneofKind !== "showInChatList" ? { user: this.encodeDemoUser(peerUserId) } : {}),
        }
        return input.oneofKind === "updateDialogOrder"
          ? { result: { oneofKind: "updateDialogOrder", updateDialogOrder: response } }
          : input.oneofKind === "updateDialogOpen"
            ? { result: { oneofKind: "updateDialogOpen", updateDialogOpen: response } }
            : { result: { oneofKind: "showInChatList", showInChatList: response } }
      }
      case "getUserSettings":
        return { result: { oneofKind: "getUserSettings", getUserSettings: { userSettings: this.userSettings } } }
      case "updateUserSettings": {
        const patch = input.updateUserSettings.userSettings
        if (!patch) return badRequest("settings")
        this.userSettings = mergeSettings(this.userSettings, patch)
        this.settingsChanged = true
        const settings = this.userSettings
        const live = this.internals.journal("user", (seq, date) =>
          Update.create({ seq, date: BigInt(date), update: { oneofKind: "updateUserSettings", updateUserSettings: { settings } } }),
        )
        this.push([live], "durable", sessionId)
        this.onChange?.({ kind: "user" })
        return {
          result: { oneofKind: "updateUserSettings", updateUserSettings: { updates: unsequenced([live]) } },
        }
      }
      case "sendComposeAction": {
        const chatId = inputPeerChatId(input.sendComposeAction.peerId)
        if (!this.chatFor(chatId)) return fail(RpcError_Code.PEER_ID_INVALID, "peer")
        this.ownCompose = {
          chatId: chatId!.toString(),
          action: input.sendComposeAction.action ?? UpdateComposeAction_ComposeAction.NONE,
          at: this.now(),
        }
        return { result: { oneofKind: "sendComposeAction", sendComposeAction: {} } }
      }
      case "invokeMessageAction":
        return this.demoInvoke(input.invokeMessageAction)
      case "searchMessages":
        return this.demoSearch(input.searchMessages)
      case "searchUsers": {
        const query = input.searchUsers.query.trim().toLowerCase()
        const limit = Math.min(50, Math.max(1, input.searchUsers.limit ?? 20))
        const users = query
          ? this.accountCalls
              .others()
              .filter((user) =>
                [user.firstName, user.lastName ?? "", user.username ?? ""].some((field) =>
                  field.toLowerCase().includes(query),
                ),
              )
              .slice(0, limit)
              .flatMap((user) => this.encodeDemoUserOrEmpty(user.id))
          : []
        return { result: { oneofKind: "searchUsers", searchUsers: { users } } }
      }
      default:
        return this.agentTurn.handle(input) ?? this.agentSettings.handle(input)
    }
  }

  setBotAccess(allowed: boolean, ownerId = this.account.users[0]!.id) {
    this.agentTurn.setOwner(allowed ? undefined : ownerId)
  }

  chatFor(chatId: bigint | undefined): ModelChat | undefined {
    return chatId == null || !this.hasAccess(chatId) ? undefined : this.chats.get(chatId)
  }

  private requireDemoChat(chatId: bigint): ModelChat {
    const chat = this.chats.get(chatId)
    if (!chat) throw new Error(`No chat ${chatId} in the demo account`)
    return chat
  }

  private requirePlan(chatId: bigint): DemoChatPlan {
    const plan = this.plans.get(chatId)
    if (!plan) throw new Error(`No chat ${chatId} in the demo account`)
    return plan
  }

  private nextPinnedOrder() {
    // Before every other pinned row.
    const orders = this.dialogOrders((dialog) => dialog.pinnedOrder !== undefined, "pinnedOrder").filter((order) => /^\w+$/.test(order))
    return orderBetween(undefined, orders.sort()[0]) ?? "p0"
  }

  nextOrder() {
    const orders = this.dialogOrders(() => true).filter((order) => /^\w+$/.test(order))
    return orderBetween(undefined, orders.sort()[0]) ?? "o0000"
  }

  /** A chat-bucket message record (re-read when served, as the base model's are). */
  private journalMessage(
    kind: "newMessage" | "editMessage",
    chatId: bigint,
    messageId: bigint,
    apply: () => void,
    exceptSession?: number,
  ): Update {
    apply()
    const live = this.internals.journal(`chat:${chatId}`, (seq, date) => {
      const message = this.storedMessage(chatId, messageId)
      if (!message) {
        return Update.create({ seq, date: BigInt(date), update: { oneofKind: "chatSkipPts", chatSkipPts: { chatId } } })
      }
      const encoded = this.encodeDemoMessage(message)
      return Update.create({
        seq,
        date: BigInt(date),
        update:
          kind === "newMessage"
            ? { oneofKind: "newMessage", newMessage: { message: encoded } }
            : { oneofKind: "editMessage", editMessage: { message: encoded } },
      })
    })
    this.push([live], "durable", exceptSession)
    return live
  }

  /** A message changed by its bot (its form closed, its question answered): an edit for everyone. */
  replaceContent(chatId: bigint, messageId: bigint, extras: DemoExtras, text?: string) {
    const message = this.lazy(chatId)?.get(messageId) ?? this.storedMessage(chatId, messageId)
    if (!message) return
    this.journalMessage("editMessage", chatId, messageId, () => {
      ;(message as DemoModelMessage).extras = extras
      if (text != null) message.text = text
      this.markEdited(message)
    })
    this.markModified(chatId, messageId)
    this.changed(chatId)
  }

  private sendWithContent(
    sessionId: number,
    input: Extract<RpcCall["input"], { oneofKind: "sendMessage" }>,
  ): RpcOutcome | undefined {
    const value = input.sendMessage
    const chatId = inputPeerChatId(value.peerId)
    const chat = this.chatFor(chatId)
    if (!chat) return fail(RpcError_Code.PEER_ID_INVALID, "peer")
    const again = value.randomId != null && this.messagesWithRandomId(value.randomId).length > 0
    const extras: DemoExtras = {}
    const media = value.media?.media
    if (media?.oneofKind) {
      const id =
        media.oneofKind === "photo"
          ? media.photo.photoId
          : media.oneofKind === "video"
            ? media.video.videoId
            : media.oneofKind === "document"
              ? media.document.documentId
              : media.oneofKind === "voice"
                ? media.voice.voiceId
                : undefined
      const kind = media.oneofKind
      const found =
        kind === "nudge"
          ? MessageMedia.create({ media })
          : id != null && kind !== "sticker" && kind !== "gif" && kind !== "remoteVideo"
            ? this.transfers.media(kind, id)
            : undefined
      if (!found && !again) return fail(RpcError_Code.MEDIA_NOT_OWNED, "media")
      if (found) extras.media = { kind: "wire", media: found }
    }
    const entities = value.entities?.entities ?? []
    if (entities.length > 0) extras.entities = entities
    const key = `${chat.id}:${chat.nextMessageId}`
    const content = Object.keys(extras).length > 0
    if (content) this.pending.set(key, extras)
    try {
      const outcome = super.handleRpc(sessionId, 0 as Method, input)
      if ("result" in outcome && content && value.randomId != null) {
        const sent = this.messagesWithRandomId(value.randomId)[0] as DemoModelMessage | undefined
        if (sent && !sent.extras) sent.extras = extras
      }
      // `super.handleRpc` logged the call; the caller logs it again.
      this.rpcLog.pop()
      if ("result" in outcome) this.changed(chat.id)
      const sent = !again && "result" in outcome ? this.latest(chat) : undefined
      if (sent) this.onSent?.(sent as DemoModelMessage)
      return outcome
    } finally {
      this.pending.delete(key)
    }
  }

  private demoRead(
    sessionId: number,
    input: Extract<RpcCall["input"], { oneofKind: "readMessages" }>,
  ): RpcOutcome | undefined {
    const chat = this.chatFor(inputPeerChatId(input.readMessages.peerId))
    if (!chat) return fail(RpcError_Code.PEER_ID_INVALID, "peer")
    const extra: Update[] = []
    if (this.dialogState.get(chat.id)?.unreadMark) {
      extra.push(...unsequenced(this.updateDialog(chat.id, { unreadMark: false }, sessionId)))
    }
    // No `maxId`: the server reads to the latest message ("Mark as Read").
    const maxId = input.readMessages.maxId ?? this.latest(chat)?.id
    const outcome = super.handleRpc(sessionId, 0 as Method, {
      oneofKind: "readMessages",
      readMessages: { ...input.readMessages, ...(maxId != null ? { maxId } : {}) },
    })
    this.rpcLog.pop()
    if ("result" in outcome) this.changed(chat.id, true)
    if (input.readMessages.readActivity) this.threadCalls.read(chat.id, { allMentions: true, allReactions: true, ...(maxId != null ? { maxId } : {}) })
    if ("result" in outcome && outcome.result.oneofKind === "readMessages" && extra.length > 0) {
      return {
        result: {
          oneofKind: "readMessages",
          readMessages: { updates: [...outcome.result.readMessages.updates, ...extra] },
        },
      }
    }
    return outcome
  }

  private demoInvoke(
    input: Extract<RpcCall["input"], { oneofKind: "invokeMessageAction" }>["invokeMessageAction"],
  ): RpcOutcome {
    const chat = this.chatFor(inputPeerChatId(input.peerId))
    if (!chat) return fail(RpcError_Code.PEER_ID_INVALID, "peer")
    const message = this.storedMessage(chat.id, input.messageId)
    if (!message) return fail(RpcError_Code.MESSAGE_ID_INVALID, "message")
    const extras = extrasOf(message)
    const isForm = input.form != null
    const action = extras?.actions?.rows.flatMap((row) => row.actions).find((entry) => entry.actionId === input.actionId)
    const form = isForm ? closeForm(extras, input.actionId) : undefined
    if (isForm ? !form : action?.action.oneofKind !== "callback") return badRequest("no such action")
    const settings = this.actionSettings
    if (settings.failNext > 0 || (settings.failureRate > 0 && this.random.next() < settings.failureRate)) {
      if (settings.failNext > 0) settings.failNext -= 1
      return fail(RpcError_Code.INTERNAL_ERROR, "The bot did not answer")
    }
    const interactionId = this.nextInteraction++
    const choice = ({ approve: "Approved", reject: "Rejected" } as Record<string, string>)[input.actionId]
    const text = isForm ? "Thanks, the release checklist is saved." : (choice ?? `${action?.text ?? "Done"}: recorded.`)
    this.schedule(settings.answerDelayMs, () => {
      if (form) this.replaceContent(chat.id, input.messageId, form)
      else if (choice) {
        const answered = decided(message, `${choice} by ${this.demoUser(this.selfUserId)!.firstName}`)
        this.replaceContent(chat.id, input.messageId, answered.extras, answered.text)
        this.agentTurn.answered(chat.id)
      }
      this.push(
        [
          Update.create({
            update: {
              oneofKind: "messageActionAnswered",
              messageActionAnswered: { interactionId, ui: { kind: { oneofKind: "toast", toast: { text } } } },
            },
          }),
        ],
        "hint",
      )
    })
    return { result: { oneofKind: "invokeMessageAction", invokeMessageAction: { interactionId } } }
  }

  private demoSearch(
    input: Extract<RpcCall["input"], { oneofKind: "searchMessages" }>["searchMessages"],
  ): RpcOutcome {
    const chat = this.chatFor(inputPeerChatId(input.peerId))
    if (!chat) return fail(RpcError_Code.PEER_ID_INVALID, "peer")
    const groups = input.queries
      .map((query) => query.toLowerCase().split(/\s+/).filter(Boolean))
      .filter((terms) => terms.length > 0)
    const filter = input.filter ?? SearchMessagesFilter.FILTER_UNSPECIFIED
    if (groups.length === 0 && filter === SearchMessagesFilter.FILTER_UNSPECIFIED) return badRequest("query")
    if (input.countOnly && groups.length === 0) return badRequest("query")
    const matches = (message: DemoModelMessage) => {
      if (groups.length > 0) {
        const text = message.text.toLowerCase()
        if (!groups.some((terms) => terms.every((term) => text.includes(term)))) return false
      }
      const kind = mediaKindOf(message.extras)
      switch (filter) {
        case SearchMessagesFilter.FILTER_PHOTOS:
          return kind === "photo"
        case SearchMessagesFilter.FILTER_VIDEOS:
          return kind === "video"
        case SearchMessagesFilter.FILTER_PHOTO_VIDEO:
          return kind === "photo" || kind === "video"
        case SearchMessagesFilter.FILTER_DOCUMENTS:
          return kind === "document"
        case SearchMessagesFilter.FILTER_VOICE_MEMOS:
          return kind === "voice"
        case SearchMessagesFilter.FILTER_LINKS:
          return hasLink(message)
        default:
          return true
      }
    }
    const limit = Math.min(100, Math.max(1, input.limit ?? 50))
    const found: DemoModelMessage[] = []
    let count = 0
    let before = input.countOnly ? undefined : input.offsetId
    const lazy = this.lazy(chat.id)
    const page = (cursor: bigint | undefined) =>
      lazy
        ? lazy.idsBefore(cursor, 500)
        : Array.from(chat.messages.keys())
            .filter((id) => cursor == null || id < cursor)
            .sort(ascending)
            .reverse()
            .slice(0, 500)
    while (true) {
      const ids = page(before)
      for (const id of ids) {
        const message = this.storedMessage(chat.id, id)
        if (!message || !matches(message)) continue
        count += 1
        if (!input.countOnly) {
          found.push(message)
          if (found.length >= limit) break
        }
      }
      if (ids.length < 500 || (!input.countOnly && found.length >= limit)) break
      before = ids[ids.length - 1]
    }
    const seq = BigInt(this.bucketSeq(`chat:${chat.id}`))
    return {
      result: {
        oneofKind: "searchMessages",
        searchMessages: input.countOnly
          ? { messages: [], seq, totalCount: count }
          : { messages: found.map((message) => this.encodeDemoMessage(message)), seq },
      },
    }
  }

  private transfer(input: RpcCall["input"]): RpcOutcome {
    const transfers = this.transfers
    switch (input.oneofKind) {
      case "createUpload":
        return { result: { oneofKind: "createUpload", createUpload: transfers.create(input.createUpload) } }
      case "saveUploadPart": {
        const { uploadId, partIndex, data } = input.saveUploadPart
        return { result: { oneofKind: "saveUploadPart", saveUploadPart: transfers.savePart(uploadId, partIndex, data) } }
      }
      case "getUploadState":
        return { result: { oneofKind: "getUploadState", getUploadState: transfers.state(input.getUploadState.uploadId) } }
      case "finishUpload":
        return { result: { oneofKind: "finishUpload", finishUpload: transfers.finish(input.finishUpload.uploadId) } }
      case "cancelUpload":
        return { result: { oneofKind: "cancelUpload", cancelUpload: transfers.cancel(input.cancelUpload.uploadId) } }
      case "getFilePart":
        return { result: { oneofKind: "getFilePart", getFilePart: transfers.getPart(input.getFilePart) } }
      default:
        return badRequest("transfer")
    }
  }

  private demoChats(): RpcOutcome {
    const chats = Array.from(this.chats.values()).filter((chat) => this.hasAccess(chat.id))
    const messages = chats.flatMap((chat) => {
      const latest = this.latest(chat)
      return latest ? [this.encodeDemoMessage(latest)] : []
    })
    const userIds = [this.selfUserId, ...this.accountCalls.others().map((user) => user.id)]
    return {
      result: {
        oneofKind: "getChats",
        getChats: {
          dialogs: chats.map((chat) => this.encodeDemoDialog(chat)),
          chats: chats.map((chat) => this.encodeDemoChat(chat)),
          spaces: this.spaceCalls.encodeSpaces(),
          users: userIds.flatMap((id) => this.encodeDemoUserOrEmpty(id)),
          messages,
          folders: this.folderCalls.encode(),
        },
      },
    }
  }

  private demoHistory(
    input: Extract<RpcCall["input"], { oneofKind: "getChatHistory" }>["getChatHistory"],
  ): RpcOutcome {
    const chat = this.chatFor(inputPeerChatId(input.peerId))
    if (!chat) return fail(RpcError_Code.PEER_ID_INVALID, "peer")
    const limit = Math.min(200, Math.max(1, input.limit ?? 60))
    const messages = chat.messages
    const lazy = messages instanceof DemoLazyMessages ? messages : undefined
    const before = (id: bigint | undefined, count: number) =>
      lazy
        ? lazy.idsBefore(id, count)
        : Array.from(messages.keys())
            .filter((candidate) => id == null || candidate < id)
            .sort(ascending)
            .reverse()
            .slice(0, count)
    const after = (id: bigint, count: number) =>
      lazy
        ? lazy.idsAfter(id, count)
        : Array.from(messages.keys())
            .filter((candidate) => candidate > id)
            .sort(ascending)
            .slice(0, count)

    let ids: bigint[]
    switch (input.mode ?? GetChatHistoryMode.HISTORY_MODE_LATEST) {
      case GetChatHistoryMode.HISTORY_MODE_UNSPECIFIED:
      case GetChatHistoryMode.HISTORY_MODE_LATEST:
        ids = input.offsetId != null ? before(input.offsetId, limit) : before(undefined, limit)
        break
      case GetChatHistoryMode.HISTORY_MODE_OLDER: {
        const beforeId = input.beforeId ?? input.offsetId
        ids = before(beforeId, limit)
        break
      }
      case GetChatHistoryMode.HISTORY_MODE_NEWER:
        if (input.afterId == null) return badRequest("afterId")
        ids = after(input.afterId, limit)
        break
      case GetChatHistoryMode.HISTORY_MODE_AROUND: {
        const anchor = input.anchorId
        if (anchor == null) return badRequest("anchorId")
        const withAnchor = input.includeAnchor !== false && messages.has(anchor)
        const beforeLimit = Math.max(0, input.beforeLimit ?? Math.floor(limit / 2))
        const afterLimit = Math.max(
          0,
          input.afterLimit ?? limit - Math.floor(limit / 2) - (withAnchor ? 1 : 0),
        )
        ids = [...before(anchor, beforeLimit), ...(withAnchor ? [anchor] : []), ...after(anchor, afterLimit)]
        break
      }
      default:
        return badRequest("mode")
    }
    const page = ids
      .sort(ascending)
      .reverse()
      .flatMap((id) => (lazy ? lazy.peek(id) : messages.get(id)) ?? [])
    return {
      result: {
        oneofKind: "getChatHistory",
        getChatHistory: {
          messages: page.map((message) => this.encodeDemoMessage(message)),
          messageAcks: this.messageAcks(page),
          seq: BigInt(this.bucketSeq(`chat:${chat.id}`)),
        },
      },
    }
  }

  // ---- Persistence -----------------------------------------------------------

  /** Everything a reload must keep: chats that changed, the user bucket, settings. */
  persistedState(): DemoPersistedState {
    const chats: DemoPersistedChat[] = []
    for (const chatId of this.touched) {
      const chat = this.chats.get(chatId)
      const plan = this.plans.get(chatId)
      const messages = this.lazy(chatId)
      if (!chat || !plan || !messages) continue
      const modified = this.modified.get(chatId)
      const count = BigInt(plan.count)
      const dialog = this.dialogState.get(chatId)
      const info = this.infos.get(chatId)
      const added = this.added.get(chatId)
      const removed = this.removed.get(chatId)
      const made = this.made.get(chatId)
      const replaced = this.replaced.get(chatId)
      const activity = this.threadCalls.persisted(chatId)
      chats.push({
        id: chatId.toString(),
        ...(made ? { made } : {}),
        seq: this.bucketSeq(`chat:${chatId}`),
        nextId: chat.nextMessageId.toString(),
        readMaxId: (this.dialogs.get(chatId)?.readMaxId ?? 0n).toString(),
        messages: messages
          .stored()
          .filter((message) => message.id > count || modified?.has(message.id) === true)
          .map((message) => {
            const extras = extrasOf(message)
            return {
              id: message.id.toString(),
              fromId: message.fromId.toString(),
              text: message.text,
              date: Number(message.date),
              ...(message.editDate != null ? { editDate: Number(message.editDate) } : {}),
              ...(message.replyToMsgId != null ? { replyToMsgId: message.replyToMsgId.toString() } : {}),
              ...(message.randomId != null ? { randomId: message.randomId.toString() } : {}),
              ...(message.reactions.length > 0
                ? {
                    reactions: message.reactions.map((reaction) => ({
                      userId: reaction.userId.toString(),
                      emoji: reaction.emoji,
                      date: Number(reaction.date),
                    })),
                  }
                : {}),
              ...(message.acks ? { acks: message.acks.map((ack) => ({ ...ack, userId: ack.userId.toString() })) } : {}),
              ...(extras ? { extras: extrasToJson(extras) } : {}),
            }
          }),
        deleted: messages.deletedSeeded().map((id) => id.toString()),
        ...(dialog ? { dialog } : {}),
        ...(chat.pins && (chat.pins.length > 0 || plan.pins) ? { pins: chat.pins.map(String) } : {}),
        ...(info ? { info } : {}),
        ...(added && added.size > 0
          ? { added: Array.from(added, ([userId, date]) => [userId.toString(), date] as [string, number]) }
          : {}),
        ...(removed && removed.size > 0 ? { removed: Array.from(removed, String) } : {}),
        ...(replaced
          ? {
              place: {
                spaceId: plan.spaceId != null ? String(plan.spaceId) : null,
                ...(plan.isPublic != null ? { isPublic: plan.isPublic } : {}),
                participants: plan.participants.map(String),
                ...(plan.orphan ? { orphan: true } : {}),
              },
            }
          : {}),
        ...(activity ? { activity } : {}),
      })
    }
    const account = this.accountCalls.persisted()
    const spaces = this.spaceCalls.persisted()
    const folders = this.folderCalls.persisted()
    const agentSettings = this.agentSettings.persisted()
    return {
      version: 2,
      seed: this.account.seed,
      scale: this.account.scale,
      anchor: this.account.anchor,
      userSeq: this.bucketSeq("user"),
      ...(this.pastMargin > 0 ? { pastMargin: this.pastMargin } : {}),
      chats,
      ...(this.dropped.size > 0 ? { dropped: Array.from(this.dropped, String) } : {}),
      ...(account ? { account } : {}),
      ...(spaces ? { spaces } : {}),
      ...(folders ? { folders } : {}),
      ...(agentSettings ? { agentSettings } : {}),
      ...(this.agentThreads.size > 0 ? { agentThreads: Array.from(this.agentThreads, ([id, context]): [string, unknown] => [id.toString(), AgentThreadContext.toJson(context)]) } : {}),
      ...(this.settingsChanged ? { userSettings: UserSettings.toJson(this.userSettings) } : {}),
    }
  }

  /**
   * Start as a server whose past is unknown: a replica from an earlier
   * session may exist, but what that session did was not saved (first run,
   * or a lost or unreadable save). Every sequence and message ID moves past
   * anything such a session could have reached, so a replica that is ahead
   * repairs (the user bucket by `getChats`, a chat on its next event) instead
   * of dropping new events as duplicates. A fresh replica repairs anyway.
   */
  assumeUnknownPast(margin = unknownPastMargin(this.now())) {
    this.pastMargin = margin
    this.setBucketHead("user", 1 + margin, this.account.anchor)
    for (const plan of this.plans.values()) {
      const chat = this.chats.get(plan.id)
      if (!chat) continue
      chat.nextMessageId = BigInt(plan.count) + 1n + BigInt(margin)
      this.setBucketHead(`chat:${plan.id}`, plan.count + margin, plan.lastDate)
    }
  }

  /**
   * Restore a persisted state onto a freshly installed account. Chat
   * sequences and message IDs move past what was saved by
   * `DEMO_RESTORE_MARGIN`, so a replica that saw events after the last save
   * never sees a sequence or an ID again (it repairs the chat instead). The
   * user bucket resumes exactly, so a reload does not refetch the chat list.
   */
  restore(state: DemoPersistedState) {
    const now = this.now()
    if (state.pastMargin) this.assumeUnknownPast(state.pastMargin)
    if (state.userSeq > 0) this.setBucketHead("user", state.userSeq, now)
    if (state.userSettings != null) {
      try {
        this.userSettings = UserSettings.fromJson(state.userSettings as never)
        this.settingsChanged = true
      } catch {
        // Unreadable settings: keep the defaults.
      }
    }
    if (state.account) this.accountCalls.restore(state.account)
    if (state.spaces) this.spaceCalls.restore(state.spaces)
    if (state.folders) this.folderCalls.restore(state.folders)
    if (state.agentSettings) this.agentSettings.restore(state.agentSettings)
    for (const [id, context] of state.agentThreads ?? []) this.agentThreads.set(BigInt(id), AgentThreadContext.fromJson(context as never))
    for (const id of state.dropped ?? []) this.dropChat(BigInt(id))
    for (const saved of state.chats) {
      const chatId = BigInt(saved.id)
      if (saved.made && !this.chats.has(chatId)) this.installMade(chatId, saved.made)
      const chat = this.chats.get(chatId)
      const plan = this.plans.get(chatId)
      if (!chat || !plan) continue
      for (const id of saved.deleted) chat.messages.delete(BigInt(id))
      const modified = new Set<bigint>()
      for (const message of saved.messages) {
        const id = BigInt(message.id)
        const seeded = id <= BigInt(plan.count) ? this.account.messageAt(plan, id) : undefined
        if (seeded) modified.add(id)
        const extras = message.extras != null ? extrasFromJson(message.extras) : seeded?.extras
        const restored: DemoModelMessage = {
          id,
          chatId,
          fromId: BigInt(message.fromId),
          text: message.text,
          date: BigInt(message.date),
          ...(message.editDate != null ? { editDate: BigInt(message.editDate) } : {}),
          ...(message.replyToMsgId != null ? { replyToMsgId: BigInt(message.replyToMsgId) } : {}),
          ...(message.randomId != null ? { randomId: BigInt(message.randomId) } : {}),
          reactions: message.reactions
            ? message.reactions.map((reaction) => ({
                userId: BigInt(reaction.userId),
                emoji: reaction.emoji,
                date: BigInt(reaction.date),
              }))
            : (seeded?.reactions ?? []),
          ...(message.acks ? { acks: message.acks.map((ack) => ({ ...ack, userId: BigInt(ack.userId) })) } : {}),
          ...(extras ? { extras } : {}),
        }
        this.importMessage(restored)
      }
      if (modified.size > 0) this.modified.set(chatId, modified)
      this.setReadMaxId(chatId, BigInt(saved.readMaxId))
      if (saved.dialog) {
        this.dialogState.set(chatId, { ...saved.dialog })
        const dialog = this.dialogs.get(chatId)
        const mode = saved.dialog.notificationMode
        if (dialog && mode !== undefined) {
          if (mode == null) delete dialog.notificationMode
          else dialog.notificationMode = mode as DialogNotificationSettings_Mode
        }
      }
      if (saved.pins) chat.pins = saved.pins.map((id) => BigInt(id))
      if (saved.info) this.infos.set(chatId, saved.info)
      if (saved.place) {
        this.replace(chatId, {
          spaceId: saved.place.spaceId != null ? BigInt(saved.place.spaceId) : undefined,
          ...(saved.place.isPublic != null ? { isPublic: saved.place.isPublic } : {}),
          participants: saved.place.participants.map(BigInt),
          ...(saved.place.orphan ? { orphan: true } : {}),
        })
      }
      // After its place, whose people they were added to.
      if (saved.added) this.added.set(chatId, new Map(saved.added.map(([userId, date]) => [BigInt(userId), date])))
      if (saved.removed) this.removed.set(chatId, new Set(saved.removed.map((id) => BigInt(id))))
      if (saved.activity) this.threadCalls.restore(chatId, saved.activity)
      const nextId = BigInt(saved.nextId) + BigInt(DEMO_RESTORE_MARGIN)
      if (nextId > chat.nextMessageId) chat.nextMessageId = nextId
      this.setBucketHead(`chat:${chatId}`, saved.seq + DEMO_RESTORE_MARGIN, now)
      this.touched.add(chatId)
      this.versions.set(chatId, (this.versions.get(chatId) ?? 0) + 1)
    }
  }
}

const hasLink = (message: DemoModelMessage) =>
  /https?:\/\//.test(message.text) ||
  (message.extras?.entities ?? []).some(
    (entity: MessageEntity) => entity.type === MessageEntity_Type.URL || entity.type === MessageEntity_Type.TEXT_URL,
  )

/** Merge a settings patch: each present section replaces its fields that are set. */
const mergeSettings = (current: UserSettings, patch: UserSettings): UserSettings => {
  const merge = <T extends object>(base: T | undefined, next: T | undefined): T | undefined =>
    next == null
      ? base
      : ({
          ...base,
          ...Object.fromEntries(Object.entries(next).filter(([, value]) => value !== undefined)),
        } as T)
  const notificationSettings = merge(current.notificationSettings, patch.notificationSettings)
  const privacySettings = patch.privacySettings ?? current.privacySettings
  const composeSettings = merge(current.composeSettings, patch.composeSettings)
  const messageGestureSettings = merge(current.messageGestureSettings, patch.messageGestureSettings)
  return {
    ...(notificationSettings ? { notificationSettings } : {}),
    ...(privacySettings ? { privacySettings } : {}),
    ...(composeSettings ? { composeSettings } : {}),
    ...(messageGestureSettings ? { messageGestureSettings } : {}),
  }
}

/** Roles as the control channel names them. */
export const demoRoleName = (role: Member_Role) =>
  role === Member_Role.OWNER ? "owner" : role === Member_Role.ADMIN ? "admin" : "member"
