import {
  ChatAcknowledgement,
  type DialogNotificationSettings_Mode,
  GetChatHistoryMode,
  GetUpdatesResult_ResultType,
  MessageAcks,
  Method,
  RpcError_Code,
  Space,
  SyncSkippedSequence_Reason,
  ThreadReferenceKind,
  Update,
  type Chat,
  type Dialog,
  type GetUpdatesInput,
  type GetUpdatesResult,
  type Peer,
  type RpcCall,
  type RpcResult,
  type SyncSkippedSequence,
  type UpdateSidecars,
} from "@inline-chat/protocol/core"
import {
  chatPeer,
  encodeChat,
  encodeDialog,
  encodeMessage,
  encodeUser,
  inputPeerChatId,
  latestMessage,
  type ModelAck,
  type ModelChat,
  type ModelDialog,
  type ModelMessage,
  type ModelUser,
} from "./protocol"
import { searchAllChats } from "./global-search"

/**
 * A small in-memory model of the Inline server for one account: users,
 * thread chats, the account's dialogs, messages, and the three kinds of sync
 * bucket (user, space, chat), each with its own sequence and journal.
 *
 * It answers the way `server/src/functions/updates.getUpdates.ts` and
 * `updates.getUpdatesState.ts` do:
 *
 * - pages hold at most `pageLimit` (100) records and account for every
 *   sequence they advance, as an update or a skipped sequence;
 * - a range wider than `replayLimit` (10,000), or a journal with a retention
 *   gap, answers `TOO_LONG` with the bucket's authoritative sequence;
 * - chat pages re-read the current message, so a deleted message replays as
 *   `chatSkipPts`, and non-empty pages carry sidecars with the chat and the
 *   dialog's current unread count;
 * - discovery pushes `chatHasNewUpdates` / `spaceHasNewUpdates` hints for
 *   buckets changed at or after the given date, before returning;
 * - `sendMessage` assigns IDs idempotently by random ID; a retry answers
 *   with `updateMessageId` only, as the server does;
 * - `readMessages` journals a user-bucket `updateReadMaxId` with the unread
 *   count at that moment and answers without a sequence;
 * - reactions are realtime only (the server does not journal them);
 * - a chat the account was removed from answers nothing, and no list, hint
 *   or push has it; the user bucket says `userRemovedFromChat`, and
 *   `userAddedToChat` once it is back. A replay leaves out records that would
 *   bring back a chat the account cannot reach now;
 * - a message to a closed chat opens it: a user-bucket `chatOpen` with the
 *   chat and the dialog as they are at that moment, the message counted, goes
 *   out before the message, and a replay brings that same copy (the page's
 *   sidecars have the current one). An archived chat comes back the same way,
 *   with a `dialogArchived`;
 * - a change of the account's own dialogs is not pushed to the session that
 *   made it, which has the answer. Pins, edits and deletions are;
 * - a page of the account's history asked for again and again is refused for a
 *   while.
 *
 * The model is the oracle: `chatState()` is the authoritative chat.
 */

export type BucketId = "user" | `chat:${bigint}` | `space:${bigint}`

type JournalEntry = {
  seq: number
  date: number
  build: () => Update | SyncSkippedSequence_Reason
}

type Bucket = {
  id: BucketId
  seq: number
  date: number
  entries: JournalEntry[]
  /** The first sequence still retained; older entries were pruned. */
  retainedFrom: number
}

export type ModelPush = {
  updates: Update[]
  /** What the push carries, for fault bookkeeping. */
  kind: "durable" | "reaction" | "read" | "hint"
  /** Messages whose reaction state the push changes. */
  reactionTargets?: Array<{ chatId: bigint; messageId: bigint }>
}

export type ModelSession = {
  readonly id: number
  close(): void
}

type SessionSink = (push: ModelPush) => void

export type RpcOutcome =
  | { result: RpcResult["result"] }
  | { error: { code: RpcError_Code; message: string } }

export type ServerModelOptions = {
  selfUserId?: bigint
  /** Server time in whole seconds. */
  now: () => number
  pageLimit?: number
  replayLimit?: number
}

export type AuthoritativeChat = {
  chatId: bigint
  messages: Array<{
    id: bigint
    fromId: bigint
    text: string
    reactions: Array<{ userId: bigint; emoji: string }>
    /** Who has acked it. */
    acks: bigint[]
    randomId?: bigint
  }>
  lastMsgId?: bigint
  /** The date of `lastMsgId`. */
  lastDate?: bigint
  pins: bigint[]
  title: string
  readMaxId: bigint
  unreadCount: number
  open?: boolean
  seq: number
}

const PAGE_LIMIT = 100
const REPLAY_LIMIT = 10_000
/** The account's own membership of a space, which has no event. */
const OWN_MEMBER_ID = 1_000_000n

const rpcError = (code: RpcError_Code, message: string): RpcOutcome => ({
  error: { code, message },
})

/** How far the sending device's clock may be from the server's and still date the message, in seconds. */
const SEND_DATE_WINDOW = 120

/** The device dates its own message; a date too far from the server's clock is replaced by it (`resolveMessageDate`). */
const sentDate = (sendDate: bigint | undefined, now: number) =>
  sendDate && Math.abs(Number(sendDate) - now) <= SEND_DATE_WINDOW ? Number(sendDate) : now

export class ServerModel {
  readonly selfUserId: bigint
  readonly users = new Map<bigint, ModelUser>()
  readonly chats = new Map<bigint, ModelChat>()
  readonly dialogs = new Map<bigint, ModelDialog>()
  readonly spaces = new Map<bigint, { id: bigint; name: string; members: bigint[] }>()
  readonly now: () => number
  pageLimit: number
  replayLimit: number
  /** Refuse the user bucket to who asks for the same page too often, as the server does. */
  limitsRepeats = true

  /** Every RPC the model answered, for assertions. */
  readonly rpcLog: Array<{ session: number; method: Method; ok: boolean }> = []
  /** Random IDs of messages refused because the account cannot reach the chat. */
  readonly refusedSends = new Set<bigint>()

  private readonly buckets = new Map<BucketId, Bucket>()
  private readonly sessions = new Map<number, SessionSink>()
  private readonly sentByRandomId = new Map<bigint, ModelMessage>()
  /**
   * Every membership event each space bucket journaled, in sequence order:
   * the member ID of an add, or `undefined` for a removal.
   */
  private readonly memberEvents = new Map<
    bigint,
    Array<{ seq: number; userId: bigint; memberId?: bigint }>
  >()
  private readonly memberIds = new Map<string, bigint>()
  /** Chats the account was removed from. */
  private readonly lost = new Set<bigint>()
  private nextSessionId = 1
  private nextSpaceMemberId = 1n
  private nextReservedChatId = 900_000n
  /** Handed out by `reserveChatIds` and not used yet. */
  private readonly reservedChatIds = new Set<bigint>()

  /** Off: `SEARCH_MESSAGES_GLOBAL` is refused. */
  globalSearch = true

  constructor(options: ServerModelOptions) {
    this.selfUserId = options.selfUserId ?? 1n
    this.now = options.now
    this.pageLimit = options.pageLimit ?? PAGE_LIMIT
    this.replayLimit = options.replayLimit ?? REPLAY_LIMIT
    this.users.set(this.selfUserId, { id: this.selfUserId, firstName: "Self" })
    this.bucket("user")
  }

  // ---- Setup --------------------------------------------------------------

  addUser(id: bigint, firstName = `User ${id}`) {
    const user = { id, firstName }
    this.users.set(id, user)
    return user
  }

  addSpace(id: bigint, name = `Space ${id}`) {
    const space = { id, name, members: [this.selfUserId] }
    this.spaces.set(id, space)
    this.bucket(`space:${id}`)
    return space
  }

  /** A thread chat the model's user belongs to, with its dialog. Made a day ago unless said otherwise. */
  addChat(options: {
    id: bigint
    title?: string
    spaceId?: bigint
    participants?: bigint[]
    createdAt?: bigint
    parent?: ModelChat["parent"]
  }) {
    const participants = Array.from(
      new Set([this.selfUserId, ...(options.participants ?? [])]),
    )
    const chat: ModelChat = {
      id: options.id,
      title: options.title ?? `Chat ${options.id}`,
      createdAt: options.createdAt ?? BigInt(this.now() - 86_400),
      ...(options.spaceId != null ? { spaceId: options.spaceId } : {}),
      ...(options.parent ? { parent: options.parent } : {}),
      participants,
      nextMessageId: 1n,
      messages: new Map(),
    }
    this.chats.set(chat.id, chat)
    this.dialogs.set(chat.id, { chatId: chat.id, readMaxId: 0n })
    this.bucket(`chat:${chat.id}`)
    return chat
  }

  /**
   * Someone, or the account's other device, starts a chat. It is not in the
   * sidebar until its first message, or not even then (`messagesOpen: false`,
   * as in a thread that mentions nobody).
   */
  startChat(options: { id: bigint; title?: string; spaceId?: bigint; participants?: bigint[]; messagesOpen?: boolean }, exceptSession?: number) {
    const chat = this.addChat(options)
    const dialog = this.requireDialog(chat.id)
    dialog.unmade = true
    if (options.messagesOpen !== false) dialog.open = false
    const live = this.journalChat(chat.id, (seq, date) =>
      // A replay encodes the chat as it is then.
      Update.create({ seq, date: BigInt(date), update: { oneofKind: "newChat", newChat: { chat: this.encodeChat(chat) } } }),
    )
    this.broadcast({ updates: [live], kind: "durable" }, exceptSession)
    return chat
  }

  /** The thread that answers a message, if it has one. */
  replyThread(message: ModelMessage): ModelChat | undefined {
    for (const chat of this.chats.values()) {
      if (chat.parent?.chatId === message.chatId && chat.parent.messageId === message.id) return chat
    }
    return undefined
  }

  /** Somebody answers a message in a thread of its own. Everybody in the chat learns it from the message, as from an edit. */
  startReplyThread(message: ModelMessage, options: { id: bigint; title?: string }): ModelChat {
    const parent = this.requireChat(message.chatId)
    const chat = this.addChat({
      id: options.id,
      title: options.title ?? message.text,
      ...(parent.spaceId != null ? { spaceId: parent.spaceId } : {}),
      participants: parent.participants,
      parent: { chatId: parent.id, messageId: message.id },
    })
    message.replies = chat.id
    const live = this.journalChat(parent.id, (seq, date) => this.messageUpdate("editMessage", parent.id, message.id, seq, date))
    this.publish(parent.id, { updates: [live], kind: "durable" })
    return chat
  }

  /**
   * `completeAlbumEdges`: at the edges a page reads toward, the messages past
   * it that go on the album of its last one come too, up to 9.
   */
  private withWholeAlbums(newestFirst: readonly ModelMessage[], page: ModelMessage[], mode: GetChatHistoryMode): ModelMessage[] {
    const first = page[0]
    const last = page.at(-1)
    if (!first || !last) return page
    const continued = (edge: ModelMessage, past: readonly ModelMessage[]) => {
      const end = past.findIndex((message) => !edge.groupedId || message.groupedId !== edge.groupedId || message.fromId !== edge.fromId)
      return past.slice(0, Math.min(end < 0 ? past.length : end, 9))
    }
    const newer = continued(first, newestFirst.slice(0, newestFirst.indexOf(first)).reverse()).reverse()
    const older = continued(last, newestFirst.slice(newestFirst.indexOf(last) + 1))
    return [
      ...(mode === GetChatHistoryMode.HISTORY_MODE_NEWER || mode === GetChatHistoryMode.HISTORY_MODE_AROUND ? newer : []),
      ...page,
      ...(mode === GetChatHistoryMode.HISTORY_MODE_NEWER ? [] : older),
    ]
  }

  /**
   * Bulk-load an existing message (seeded history). Nothing is journaled;
   * pair it with `setBucketHead` so the bucket's sequence covers the import.
   */
  importMessage(message: ModelMessage) {
    const chat = this.requireChat(message.chatId)
    chat.messages.set(message.id, message)
    if (message.id >= chat.nextMessageId) chat.nextMessageId = message.id + 1n
    if (message.randomId != null) this.sentByRandomId.set(message.randomId, message)
  }

  setReadMaxId(chatId: bigint, readMaxId: bigint) {
    this.requireDialog(chatId).readMaxId = readMaxId
  }

  /**
   * Set a bucket's sequence as if `seq` records had been journaled and then
   * pruned by retention: replaying from below it answers `TOO_LONG`.
   */
  setBucketHead(bucketId: BucketId, seq: number, date: number) {
    const bucket = this.bucket(bucketId)
    bucket.seq = seq
    bucket.date = date
    bucket.entries = []
    bucket.retainedFrom = seq + 1
  }

  // ---- Sessions -----------------------------------------------------------

  /** Register a connected session that receives live pushes. */
  connect(sink: SessionSink): ModelSession {
    const id = this.nextSessionId++
    this.sessions.set(id, sink)
    return {
      id,
      close: () => {
        this.sessions.delete(id)
      },
    }
  }

  // ---- Server-side events ---------------------------------------------------

  /** Another user (or, with `fromId: selfUserId`, another device) posts. */
  postMessage(options: {
    chatId: bigint
    fromId: bigint
    text: string
    replyToMsgId?: bigint
    groupedId?: bigint
    media?: ModelMessage["media"]
    hasLink?: boolean
    quiet?: boolean
  }): ModelMessage {
    const chat = this.requireChat(options.chatId)
    const date = BigInt(this.now())
    const message: ModelMessage = {
      id: chat.nextMessageId++,
      chatId: chat.id,
      fromId: options.fromId,
      text: options.text,
      date,
      ...(options.replyToMsgId != null ? { replyToMsgId: options.replyToMsgId } : {}),
      reactions: [],
      ...(options.groupedId != null ? { groupedId: options.groupedId } : {}),
      ...(options.media ? { media: options.media } : {}),
      ...(options.hasLink ? { hasLink: true } : {}),
      ...(options.quiet ? { quiet: true } : {}),
    }
    chat.messages.set(message.id, message)
    const live = this.journalChat(chat.id, (seq, journalDate) =>
      this.newMessageUpdate(chat.id, message.id, seq, journalDate),
    )
    if (options.fromId !== this.selfUserId && this.hasAccess(chat.id)) {
      // A closed chat opens again, one that is only archived comes back out: not everybody follows it.
      if (this.requireDialog(chat.id).open === false) this.setOpen(chat.id, true)
      if (this.requireDialog(chat.id).archived) this.setArchived(chat.id, false)
    }
    this.publish(chat.id, { updates: [live], kind: "durable" })
    return message
  }

  /**
   * The account closes or opens a chat in the sidebar of another device; false when it is so already. Opening takes
   * it out of the archive. One that was never opened is as good as closed: closing it is told to nobody.
   */
  setOpen(chatId: bigint, open: boolean, exceptSession?: number) {
    const dialog = this.madeDialog(chatId)
    const changes = open ? dialog.open !== true || dialog.archived === true : dialog.open === true
    dialog.open = open
    if (!changes) return false
    if (open) dialog.archived = false
    const chat = this.encodeChat(this.requireChat(chatId))
    const snapshot = encodeDialog(this.requireChat(chatId), dialog, this.unreadCount(chatId))
    const live = this.journalAccess(chatId, (seq, date) =>
      Update.create({ seq, date: BigInt(date), update: { oneofKind: "chatOpen", chatOpen: { chat, dialog: snapshot } } }),
    )
    this.broadcast({ updates: [live], kind: "durable" }, exceptSession)
    return true
  }

  /** The account archives a chat, or takes it back out, on another device. */
  setArchived(chatId: bigint, archived: boolean, exceptSession?: number) {
    const dialog = this.madeDialog(chatId)
    if ((dialog.archived ?? false) === archived) return
    dialog.archived = archived
    const update = { oneofKind: "dialogArchived" as const, dialogArchived: { peerId: chatPeer(chatId), archived } }
    this.journal("user", (seq, date) => Update.create({ seq, date: BigInt(date), update }))
    this.broadcast({ updates: [Update.create({ update })], kind: "read" }, exceptSession)
  }

  renameChat(chatId: bigint, title: string) {
    this.requireChat(chatId).title = title
    const live = this.journalChat(chatId, (seq, date) =>
      Update.create({ seq, date: BigInt(date), update: { oneofKind: "chatInfo", chatInfo: { chatId, title } } }),
    )
    this.publish(chatId, { updates: [live], kind: "durable" })
  }

  editMessage(chatId: bigint, messageId: bigint, text: string) {
    const message = this.requireMessage(chatId, messageId)
    message.text = text
    this.markEdited(message)
    message.rev = (message.rev ?? 0n) + 1n
    const live = this.journalChat(chatId, (seq, date) =>
      this.messageUpdate("editMessage", chatId, messageId, seq, date),
    )
    this.publish(chatId, { updates: [live], kind: "durable" })
    return live
  }

  protected markEdited(message: ModelMessage) {
    message.editDate = BigInt(this.now())
  }

  deleteMessages(chatId: bigint, messageIds: bigint[]) {
    const chat = this.requireChat(chatId)
    for (const id of messageIds) {
      const message = chat.messages.get(id)
      // The server deletes the row, random ID included: a send still being retried makes a new message.
      if (message?.randomId != null) this.sentByRandomId.delete(message.randomId)
      chat.messages.delete(id)
    }
    if (chat.pins) chat.pins = chat.pins.filter((id) => chat.messages.has(id))
    const ids = messageIds.slice()
    const live = this.journalChat(chatId, (seq, date) =>
      Update.create({
        seq,
        date: BigInt(date),
        update: {
          oneofKind: "deleteMessages",
          deleteMessages: { messageIds: ids, peerId: chatPeer(chatId) },
        },
      }),
    )
    this.publish(chatId, { updates: [live], kind: "durable" })
    return live
  }

  /** Somebody clears the chat for everyone, or its history from before a date, as auto-delete does: one update for all of it. */
  clearHistory(chatId: bigint, beforeDate?: bigint) {
    const chat = this.requireChat(chatId)
    for (const { id, date, randomId } of chat.messages.values()) {
      if (beforeDate != null && date >= beforeDate) continue
      if (randomId != null) this.sentByRandomId.delete(randomId)
      chat.messages.delete(id)
    }
    if (chat.pins) chat.pins = chat.pins.filter((id) => chat.messages.has(id))
    const live = this.journalChat(chatId, (seq, date) =>
      Update.create({
        seq,
        date: BigInt(date),
        update: {
          oneofKind: "clearChatHistory",
          clearChatHistory: {
            target: { oneofKind: "peerId", peerId: chatPeer(chatId) },
            ...(beforeDate != null ? { beforeDate } : {}),
            deleteReplyThreads: false,
            deletedChatIds: [],
            orphanedChatIds: [],
            detachedChatIds: [],
          },
        },
      }),
    )
    this.publish(chatId, { updates: [live], kind: "durable" })
  }

  addReaction(chatId: bigint, messageId: bigint, userId: bigint, emoji: string) {
    const message = this.requireMessage(chatId, messageId)
    const date = BigInt(this.now())
    message.reactions = [
      ...message.reactions.filter(
        (reaction) => reaction.userId !== userId || reaction.emoji !== emoji,
      ),
      { userId, emoji, date },
    ]
    this.publish(chatId, {
      kind: "reaction",
      reactionTargets: [{ chatId, messageId }],
      updates: [
        Update.create({
          update: {
            oneofKind: "updateReaction",
            updateReaction: {
              reaction: { emoji, userId, messageId, chatId, date },
            },
          },
        }),
      ],
    })
  }

  /** Pins a message for everyone, or unpins it. The record keeps the whole list as it was then. */
  setPinned(chatId: bigint, messageId: bigint, pinned: boolean): Update | undefined {
    const chat = this.requireChat(chatId)
    this.requireMessage(chatId, messageId)
    chat.pins = [...(pinned ? [messageId] : []), ...(chat.pins ?? []).filter((id) => id !== messageId)]
    const messageIds = chat.pins.slice()
    const live = this.journalChat(chatId, (seq, date) =>
      Update.create({
        seq,
        date: BigInt(date),
        update: { oneofKind: "pinnedMessages", pinnedMessages: { peerId: chatPeer(chatId), messageIds } },
      }),
    )
    this.publish(chatId, { updates: [live], kind: "durable" })
    return live
  }

  removeReaction(chatId: bigint, messageId: bigint, userId: bigint, emoji: string) {
    const message = this.requireMessage(chatId, messageId)
    message.reactions = message.reactions.filter(
      (reaction) => reaction.userId !== userId || reaction.emoji !== emoji,
    )
    this.publish(chatId, {
      kind: "reaction",
      reactionTargets: [{ chatId, messageId }],
      updates: [
        Update.create({
          update: {
            oneofKind: "deleteReaction",
            deleteReaction: { emoji, chatId, messageId, userId },
          },
        }),
      ],
    })
  }

  /**
   * Somebody acks a message, or takes it back (`messages.acknowledgeMessages.ts`): journaled, and the revision is the
   * record's sequence. `expected` is the state the caller saw of its own; another one now, or nothing to change,
   * leaves it as it is.
   */
  acknowledge(chatId: bigint, messageId: bigint, userId: bigint, clear = false, expected?: number, exceptSession?: number): Update | undefined {
    const message = this.requireMessage(chatId, messageId)
    const stored = message.acks?.find((ack) => ack.userId === userId)
    if (clear ? !stored || stored.cleared : stored?.cleared === false) return undefined
    if (expected !== undefined && expected !== (stored?.revision ?? 0)) return undefined
    const live = this.journalChat(chatId, (seq, date) =>
      Update.create({
        seq,
        date: BigInt(date),
        update: { oneofKind: "acknowledgement", acknowledgement: this.encodeAck(chatId, messageId, { userId, revision: seq, cleared: clear }) },
      }),
    )
    message.acks = [...(message.acks ?? []).filter((ack) => ack.userId !== userId), { userId, revision: live.seq!, cleared: clear }]
    this.publish(chatId, { updates: [live], kind: "durable" }, exceptSession)
    return live
  }

  private encodeAck(chatId: bigint, messageId: bigint, { userId, revision, cleared }: ModelAck): ChatAcknowledgement {
    const user = this.users.get(userId)
    const state = { userId, revision: BigInt(revision), cleared }
    return ChatAcknowledgement.create({
      chatId,
      ...state,
      maxId: messageId,
      messageAck: { messageId, ...state },
      ...(user ? { user: { ...encodeUser(user), min: true } } : {}),
      peerId: chatPeer(chatId),
    })
  }

  /** Every ack of these messages, undone ones too, as a page has them (`getMessageAcknowledgements`). */
  protected messageAcks(messages: readonly ModelMessage[]): MessageAcks {
    const acks = messages.flatMap(({ id, acks = [] }) =>
      acks.map(({ userId, revision, cleared }) => ({ messageId: id, userId, revision: BigInt(revision), cleared })),
    )
    const users = new Set(acks.flatMap(({ userId }) => this.users.get(userId) ?? []))
    return MessageAcks.create({ acks, users: Array.from(users, (user) => ({ ...encodeUser(user), min: true })) })
  }

  /** Whether the account can reach the chat. */
  hasAccess(chatId: bigint) {
    return this.chats.has(chatId) && !this.lost.has(chatId)
  }

  /** Somebody removes the account from a chat. Its dialog stays on the server, as it was. */
  removeSelf(chatId: bigint) {
    const chat = this.requireChat(chatId)
    chat.participants = chat.participants.filter((id) => id !== this.selfUserId)
    const removed = this.journalChat(chatId, (seq, date) =>
      Update.create({
        seq,
        date: BigInt(date),
        update: { oneofKind: "participantDelete", participantDelete: { chatId, userId: this.selfUserId } },
      }),
    )
    const live = this.journal("user", (seq, date) =>
      Update.create({ seq, date: BigInt(date), update: { oneofKind: "userRemovedFromChat", userRemovedFromChat: { chatId } } }),
    )
    this.lost.add(chatId)
    this.broadcast({ updates: [live], kind: "durable" })
    this.broadcast({ updates: [removed], kind: "durable" })
  }

  /** Somebody adds the account back. */
  addSelf(chatId: bigint) {
    const chat = this.requireChat(chatId)
    chat.participants.push(this.selfUserId)
    this.lost.delete(chatId)
    this.journalChat(chatId, (seq, date) =>
      Update.create({
        seq,
        date: BigInt(date),
        update: { oneofKind: "participantAdd", participantAdd: { chatId, participant: { userId: this.selfUserId, date: BigInt(date) } } },
      }),
    )
    const live = this.journalAccess(chatId, (seq, date) =>
      Update.create({
        seq,
        date: BigInt(date),
        update: { oneofKind: "userAddedToChat", userAddedToChat: { chatId, participant: { userId: this.selfUserId, date: BigInt(date) } } },
      }),
    )
    this.broadcast({ updates: [this.chatHint(chatId)], kind: "hint" })
    this.broadcast({ updates: [live], kind: "durable" })
  }

  /**
   * Somebody joins a chat, or leaves it. Who joins comes with the next
   * catch-up, which the sessions are asked to make; who leaves is pushed.
   */
  setParticipant(chatId: bigint, userId: bigint, member: boolean, exceptSession?: number) {
    const chat = this.requireChat(chatId)
    if (chat.participants.includes(userId) === member) return false
    chat.participants = member ? [...chat.participants, userId] : chat.participants.filter((id) => id !== userId)
    const live = this.journalChat(chatId, (seq, date) =>
      Update.create({
        seq,
        date: BigInt(date),
        update: member
          ? { oneofKind: "participantAdd", participantAdd: { chatId, participant: { userId, date: BigInt(date) } } }
          : { oneofKind: "participantDelete", participantDelete: { chatId, userId } },
      }),
    )
    this.publish(chatId, member ? { updates: [this.chatHint(chatId)], kind: "hint" } : { updates: [live], kind: "durable" }, exceptSession)
    return true
  }

  /** Somebody moves a thread into a space, or home. It is pushed with no sequence. */
  moveChat(chatId: bigint, spaceId: bigint | undefined) {
    const chat = this.requireChat(chatId)
    const oldSpaceId = chat.spaceId
    if (spaceId == null) delete chat.spaceId
    else chat.spaceId = spaceId
    // A replay encodes the chat as it is then.
    const update = () => ({
      oneofKind: "chatMoved" as const,
      chatMoved: {
        chat: this.encodeChat(chat),
        ...(oldSpaceId != null ? { oldSpaceId } : {}),
        ...(spaceId != null ? { newSpaceId: spaceId } : {}),
      },
    })
    this.journalChat(chatId, (seq, date) => Update.create({ seq, date: BigInt(date), update: update() }))
    this.publish(chatId, { updates: [Update.create({ update: update() })], kind: "durable" })
  }

  /** The account's other device reads a chat up to `maxId`. */
  readOnOtherDevice(chatId: bigint, maxId: bigint) {
    const live = this.applyRead(chatId, maxId)
    if (live) this.broadcast({ updates: [live], kind: "read" })
  }

  /** The account marks a chat as unread on another device. No update when it was. */
  markUnreadOnOtherDevice(chatId: bigint, exceptSession?: number): Update | undefined {
    if (this.madeDialog(chatId).unreadMark) return undefined
    const live = this.setUnreadMark(chatId, true)
    this.broadcast({ updates: [live], kind: "read" }, exceptSession)
    return live
  }

  /**
   * Another user joins a space: a space-bucket `spaceMemberAdd` with a new
   * membership generation (the server's immutable member ID).
   */
  addSpaceMember(spaceId: bigint, userId: bigint) {
    const space = this.spaces.get(spaceId)
    if (!space) throw new Error(`No space ${spaceId}`)
    if (!space.members.includes(userId)) space.members.push(userId)
    const user = this.users.get(userId) ?? this.addUser(userId)
    const memberId = this.nextSpaceMemberId++
    this.memberIds.set(`${spaceId}:${userId}`, memberId)
    const live = this.journal(`space:${spaceId}`, (seq, date) => {
      this.noteMemberEvent(spaceId, { seq, userId, memberId })
      return Update.create({
        seq,
        date: BigInt(date),
        update: {
          oneofKind: "spaceMemberAdd",
          spaceMemberAdd: {
            member: {
              id: memberId,
              spaceId,
              userId,
              date: BigInt(date),
              canAccessPublicChats: true,
            },
            user: encodeUser(user),
          },
        },
      })
    })
    this.broadcast({ updates: [live], kind: "durable" })
  }

  /**
   * Another user leaves a space: a space-bucket `spaceMemberDelete` naming
   * the membership generation it ends. Returns false when the user is not a
   * member (or is the model's own user, whose removal is not modeled).
   */
  removeSpaceMember(spaceId: bigint, userId: bigint) {
    const space = this.spaces.get(spaceId)
    if (!space) throw new Error(`No space ${spaceId}`)
    const memberId = this.memberIds.get(`${spaceId}:${userId}`)
    if (userId === this.selfUserId || memberId == null) return false
    space.members = space.members.filter((member) => member !== userId)
    this.memberIds.delete(`${spaceId}:${userId}`)
    const live = this.journal(`space:${spaceId}`, (seq, date) => {
      this.noteMemberEvent(spaceId, { seq, userId })
      return Update.create({
        seq,
        date: BigInt(date),
        update: {
          oneofKind: "spaceMemberDelete",
          spaceMemberDelete: { spaceId, userId, memberId },
        },
      })
    })
    this.broadcast({ updates: [live], kind: "durable" })
    return true
  }

  /** Users with a membership generation in the space now (self excluded). */
  spaceMemberUserIds(spaceId: bigint): bigint[] {
    return Array.from(this.memberIds.keys())
      .filter((key) => key.startsWith(`${spaceId}:`))
      .map((key) => BigInt(key.slice(`${spaceId}:`.length)))
  }

  /**
   * The roster the space bucket's events build through `seq`: user ID to
   * member ID. This is what a replica whose space cursor is at `seq` holds.
   */
  spaceMembersThrough(spaceId: bigint, seq: number): Map<bigint, bigint> {
    const members = new Map<bigint, bigint>()
    for (const event of this.memberEvents.get(spaceId) ?? []) {
      if (event.seq > seq) break
      if (event.memberId == null) members.delete(event.userId)
      else members.set(event.userId, event.memberId)
    }
    return members
  }

  /**
   * The account changes a chat's notification mode, on another device unless
   * a session is given: a user-bucket `dialogNotificationSettings`, pushed
   * without its sequence. `undefined` resets it to the global settings.
   */
  setNotificationMode(
    chatId: bigint,
    mode: DialogNotificationSettings_Mode | undefined,
    exceptSession?: number,
  ): Update {
    const dialog = this.madeDialog(chatId)
    if (mode == null) delete dialog.notificationMode
    else dialog.notificationMode = mode
    const update = {
      oneofKind: "dialogNotificationSettings" as const,
      dialogNotificationSettings: { peerId: chatPeer(chatId), ...(mode != null ? { notificationSettings: { mode } } : {}) },
    }
    this.journal("user", (seq, date) => Update.create({ seq, date: BigInt(date), update }))
    const live = Update.create({ update })
    this.broadcast({ updates: [live], kind: "read" }, exceptSession)
    return live
  }

  /**
   * A user-bucket record of a kind the web client has no model for
   * (`agentSettings`): the client must store it raw (invariant 7).
   */
  addRawRecord() {
    this.recordForAccount({ oneofKind: "agentSettings", agentSettings: {} })
  }

  /** A record of the account's of which the model keeps no state: journaled and pushed as it is. */
  recordForAccount(update: Update["update"]) {
    const live = this.journal("user", (seq, date) => Update.create({ seq, date: BigInt(date), update }))
    this.broadcast({ updates: [live], kind: "durable" })
  }

  private noteMemberEvent(
    spaceId: bigint,
    event: { seq: number; userId: bigint; memberId?: bigint },
  ) {
    const events = this.memberEvents.get(spaceId) ?? []
    if (events.some((existing) => existing.seq === event.seq)) return
    events.push(event)
    events.sort((left, right) => left.seq - right.seq)
    this.memberEvents.set(spaceId, events)
  }

  /**
   * A durable record the account's sessions must account for but that has
   * no projection (the server answers it as `IRRELEVANT_TO_BUCKET`).
   */
  addIrrelevantRecord(bucket: "user" | `space:${bigint}`) {
    this.journal(bucket, () => SyncSkippedSequence_Reason.IRRELEVANT_TO_BUCKET)
  }

  /** Prune journal entries up to `throughSeq`, as retention does. */
  pruneJournal(bucketId: BucketId, throughSeq: number) {
    const bucket = this.bucket(bucketId)
    bucket.retainedFrom = Math.max(bucket.retainedFrom, throughSeq + 1)
    bucket.entries = bucket.entries.filter((entry) => entry.seq > throughSeq)
  }

  // ---- Oracle ---------------------------------------------------------------

  bucketSeq(bucketId: BucketId): number {
    return this.bucket(bucketId).seq
  }

  bucketIds(): BucketId[] {
    return Array.from(this.buckets.keys())
  }

  /** Sequence and kind of each retained journal record, as served now. */
  journalKinds(bucketId: BucketId): Array<{ seq: number; kind: string }> {
    return this.bucket(bucketId).entries.map((entry) => {
      const built = entry.build()
      return {
        seq: entry.seq,
        kind: typeof built === "number" ? "skipped" : (built.update.oneofKind ?? "unknown"),
      }
    })
  }

  unreadCount(chatId: bigint): number {
    const chat = this.requireChat(chatId)
    const dialog = this.requireDialog(chatId)
    let count = 0
    for (const message of chat.messages.values()) {
      if (message.fromId !== this.selfUserId && !message.quiet && message.id > dialog.readMaxId) count += 1
    }
    return count
  }

  chatState(chatId: bigint): AuthoritativeChat {
    const chat = this.requireChat(chatId)
    const messages = Array.from(chat.messages.values())
      .sort((left, right) => (left.id < right.id ? -1 : 1))
      .map((message) => ({
        id: message.id,
        fromId: message.fromId,
        text: message.text,
        reactions: message.reactions
          .map(({ userId, emoji }) => ({ userId, emoji }))
          .sort(compareReactions),
        acks: (message.acks ?? []).filter(({ cleared }) => !cleared).map(({ userId }) => userId),
        ...(message.randomId != null ? { randomId: message.randomId } : {}),
      }))
    const latest = latestMessage(chat)
    const { readMaxId, open } = this.requireDialog(chatId)
    return {
      chatId,
      messages,
      ...(latest ? { lastMsgId: latest.id, lastDate: latest.date } : {}),
      title: chat.title,
      pins: (chat.pins ?? []).slice(),
      readMaxId,
      unreadCount: this.unreadCount(chatId),
      ...(open != null ? { open } : {}),
      seq: this.bucketSeq(`chat:${chatId}`),
    }
  }

  /** Messages the model's user sent with this random ID (0 or 1). */
  messagesWithRandomId(randomId: bigint): ModelMessage[] {
    const message = this.sentByRandomId.get(randomId)
    return message && this.chats.get(message.chatId)?.messages.has(message.id)
      ? [message]
      : []
  }

  // ---- RPC ------------------------------------------------------------------

  /**
   * Answer one RPC for `sessionId`. Hints that a real server pushes before
   * the result (discovery) are pushed to the session before this returns.
   */
  handleRpc(sessionId: number, method: Method, input: RpcCall["input"]): RpcOutcome {
    const outcome = this.dispatch(sessionId, method, input)
    this.rpcLog.push({ session: sessionId, method, ok: "result" in outcome })
    return outcome
  }

  private dispatch(sessionId: number, method: Method, input: RpcCall["input"]): RpcOutcome {
    switch (input.oneofKind) {
      case "getUserSettings":
        return { result: { oneofKind: "getUserSettings", getUserSettings: {} } }
      case "getMe":
        return {
          result: { oneofKind: "getMe", getMe: { user: encodeUser(this.self()) } },
        }
      case "getUpdatesState":
        return this.getUpdatesState(sessionId, input.getUpdatesState.date)
      case "getUpdates":
        return this.getUpdates(input.getUpdates)
      case "sendMessage": {
        const chat = this.reachable(inputPeerChatId(input.sendMessage.peerId))
        if (!chat) {
          if (input.sendMessage.randomId != null) this.refusedSends.add(input.sendMessage.randomId)
          return rpcError(RpcError_Code.PEER_ID_INVALID, "peer")
        }
        return this.sendMessage(sessionId, chat.id, input.sendMessage)
      }
      case "readMessages": {
        const chat = this.reachable(inputPeerChatId(input.readMessages.peerId))
        if (!chat) return rpcError(RpcError_Code.PEER_ID_INVALID, "peer")
        const maxId = input.readMessages.maxId ?? latestMessage(chat)?.id
        const live =
          maxId == null ? undefined : this.applyRead(chat.id, maxId)
        if (live) {
          this.broadcast({ updates: [live], kind: "read" }, sessionId)
        }
        return {
          result: {
            oneofKind: "readMessages",
            readMessages: { updates: live ? [live] : [] },
          },
        }
      }
      case "markAsUnread": {
        const chat = this.reachable(inputPeerChatId(input.markAsUnread.peerId))
        if (!chat) return rpcError(RpcError_Code.PEER_ID_INVALID, "peer")
        const live = this.markUnreadOnOtherDevice(chat.id, sessionId)
        return { result: { oneofKind: "markAsUnread", markAsUnread: { updates: live ? [live] : [] } } }
      }
      case "updateDialogOpen": {
        const chat = this.reachable(inputPeerChatId(input.updateDialogOpen.peerId))
        if (!chat) return rpcError(RpcError_Code.PEER_ID_INVALID, "peer")
        this.setOpen(chat.id, input.updateDialogOpen.open, sessionId)
        const dialog = encodeDialog(chat, this.madeDialog(chat.id), this.unreadCount(chat.id))
        return { result: { oneofKind: "updateDialogOpen", updateDialogOpen: { chat: this.encodeChat(chat), dialog } } }
      }
      case "updateDialogArchived": {
        const chat = this.reachable(inputPeerChatId(input.updateDialogArchived.peerId))
        if (!chat) return rpcError(RpcError_Code.PEER_ID_INVALID, "peer")
        const { archived } = input.updateDialogArchived
        this.setArchived(chat.id, archived, sessionId)
        const update = { oneofKind: "dialogArchived" as const, dialogArchived: { peerId: chatPeer(chat.id), archived } }
        return { result: { oneofKind: "updateDialogArchived", updateDialogArchived: { updates: [Update.create({ update })] } } }
      }
      case "updateDialogNotificationSettings": {
        const { peerId, notificationSettings } = input.updateDialogNotificationSettings
        const chat = this.reachable(inputPeerChatId(peerId))
        if (!chat) return rpcError(RpcError_Code.PEER_ID_INVALID, "peer")
        const live = this.setNotificationMode(chat.id, notificationSettings?.mode, sessionId)
        return { result: { oneofKind: "updateDialogNotificationSettings", updateDialogNotificationSettings: { updates: [live] } } }
      }
      case "pinMessage": {
        const chat = this.reachable(inputPeerChatId(input.pinMessage.peerId))
        if (!chat) return rpcError(RpcError_Code.PEER_ID_INVALID, "peer")
        const { messageId, unpin } = input.pinMessage
        if (!chat.messages.has(messageId)) return rpcError(RpcError_Code.MESSAGE_ID_INVALID, "message")
        const live = this.setPinned(chat.id, messageId, !unpin)
        return { result: { oneofKind: "pinMessage", pinMessage: { updates: live ? [live] : [] } } }
      }
      case "acknowledgeMessages": {
        const { messageId, maxId, clear, expectedRevision } = input.acknowledgeMessages
        const chat = this.reachable(inputPeerChatId(input.acknowledgeMessages.peerId))
        if (!chat) return rpcError(RpcError_Code.PEER_ID_INVALID, "peer")
        if (messageId === undefined || maxId !== 0n) return rpcError(RpcError_Code.BAD_REQUEST, "one message by its own ID")
        const message = chat.messages.get(messageId)
        if (!message) return clear ? { result: { oneofKind: "acknowledgeMessages", acknowledgeMessages: { updates: [] } } } : rpcError(RpcError_Code.BAD_REQUEST, "message")
        const live = this.acknowledge(chat.id, messageId, this.selfUserId, clear, Number(expectedRevision), sessionId)
        // Nothing changed: the answer says how it stands, without a sequence.
        const stands = message.acks?.find((ack) => ack.userId === this.selfUserId)
        const update = live ?? (stands && Update.create({ update: { oneofKind: "acknowledgement", acknowledgement: this.encodeAck(chat.id, messageId, stands) } }))
        return { result: { oneofKind: "acknowledgeMessages", acknowledgeMessages: { updates: update ? [update] : [] } } }
      }
      case "editMessage": {
        const chat = this.reachable(inputPeerChatId(input.editMessage.peerId))
        if (!chat) return rpcError(RpcError_Code.PEER_ID_INVALID, "peer")
        const { messageId, text } = input.editMessage
        if (chat.messages.get(messageId)?.fromId !== this.selfUserId) return rpcError(RpcError_Code.MESSAGE_ID_INVALID, "message")
        return { result: { oneofKind: "editMessage", editMessage: { updates: [this.editMessage(chat.id, messageId, text)] } } }
      }
      case "deleteMessages": {
        const chat = this.reachable(inputPeerChatId(input.deleteMessages.peerId))
        if (!chat) return rpcError(RpcError_Code.PEER_ID_INVALID, "peer")
        // The server refuses only when all of them are gone; its record names every one asked for.
        if (!input.deleteMessages.messageIds.some((id) => chat.messages.has(id))) return rpcError(RpcError_Code.MESSAGE_ID_INVALID, "message")
        const live = this.deleteMessages(chat.id, input.deleteMessages.messageIds)
        return { result: { oneofKind: "deleteMessages", deleteMessages: { updates: [live] } } }
      }
      case "getChat": {
        const chatId = inputPeerChatId(input.getChat.peerId)
        const chat = this.reachable(chatId)
        if (!chat) return rpcError(RpcError_Code.CHAT_ID_INVALID, "chat")
        const anchor = chat.parent && this.reachable(chat.parent.chatId)?.messages.get(chat.parent.messageId)
        return {
          result: {
            oneofKind: "getChat",
            getChat: {
              ...(anchor ? { anchorMessage: encodeMessage(anchor, this.selfUserId) } : {}),
              chat: this.encodeChat(chat),
              dialog: encodeDialog(chat, this.madeDialog(chat.id), this.unreadCount(chat.id)),
              pinnedMessageIds: (chat.pins ?? []).slice(),
              messages: [],
            },
          },
        }
      }
      case "getMessages": {
        const chatId = inputPeerChatId(input.getMessages.peerId)
        const chat = this.reachable(chatId)
        if (!chat) return rpcError(RpcError_Code.PEER_ID_INVALID, "peer")
        // In the order asked for; one that is gone is left out (`messages.getMessages.ts`).
        const found = Array.from(new Set(input.getMessages.messageIds)).flatMap((id) => chat.messages.get(id) ?? [])
        const messages = found.map((message) => encodeMessage(message, this.selfUserId))
        return {
          result: {
            oneofKind: "getMessages",
            getMessages: { messages, messageAcks: this.messageAcks(found), seq: BigInt(this.bucketSeq(`chat:${chat.id}`)) },
          },
        }
      }

      case "getChatHistory": {
        const chatId = inputPeerChatId(input.getChatHistory.peerId)
        const chat = this.reachable(chatId)
        if (!chat) return rpcError(RpcError_Code.PEER_ID_INVALID, "peer")
        // Newest first, as `messages.getChatHistory.ts` answers every mode.
        const history = input.getChatHistory
        // `validateHistoryId`: message IDs start at 1.
        if ([history.beforeId, history.afterId, history.anchorId].some((id) => id !== undefined && id <= 0n)) {
          return rpcError(RpcError_Code.BAD_REQUEST, "history IDs start at 1")
        }
        const limit = Math.max(1, history.limit ?? 50)
        const newestFirst = Array.from(chat.messages.values()).sort((left, right) =>
          left.id > right.id ? -1 : 1,
        )
        let page: ModelMessage[]
        switch (history.mode) {
          case GetChatHistoryMode.HISTORY_MODE_LATEST:
            page = newestFirst.slice(0, limit)
            break
          case GetChatHistoryMode.HISTORY_MODE_OLDER: {
            const before = history.beforeId
            if (before == null) return rpcError(RpcError_Code.BAD_REQUEST, "older needs beforeId")
            page = newestFirst.filter((message) => message.id < before).slice(0, limit)
            break
          }
          case GetChatHistoryMode.HISTORY_MODE_NEWER: {
            const after = history.afterId
            if (after == null) return rpcError(RpcError_Code.BAD_REQUEST, "newer needs afterId")
            page = newestFirst
              .filter((message) => message.id > after)
              .slice(-limit)
            break
          }
          case GetChatHistoryMode.HISTORY_MODE_AROUND: {
            const anchor = history.anchorId
            if (anchor == null) return rpcError(RpcError_Code.BAD_REQUEST, "around needs anchorId")
            const newer = newestFirst
              .filter((message) => message.id > anchor)
              .slice(-(history.afterLimit ?? 25))
            const older = newestFirst
              .filter((message) => message.id < anchor)
              .slice(0, history.beforeLimit ?? 25)
            const self = (history.includeAnchor ?? true)
              ? newestFirst.filter((message) => message.id === anchor)
              : []
            page = [...newer, ...self, ...older]
            break
          }
          default:
            return rpcError(RpcError_Code.BAD_REQUEST, "unknown history mode")
        }
        const messages = this.withWholeAlbums(newestFirst, page, history.mode).map((message) => encodeMessage(message, this.selfUserId))
        return {
          result: {
            oneofKind: "getChatHistory",
            getChatHistory: { messages, messageAcks: this.messageAcks(page), seq: BigInt(this.bucketSeq(`chat:${chat.id}`)) },
          },
        }
      }
      case "reserveChatIds": {
        const count = Math.max(0, Math.min(input.reserveChatIds.count, 20))
        const expiresAt = BigInt(this.now() + 24 * 60 * 60)
        return {
          result: {
            oneofKind: "reserveChatIds",
            reserveChatIds: {
              reservations: Array.from({ length: count }, () => {
                this.reservedChatIds.add(this.nextReservedChatId)
                return { chatId: this.nextReservedChatId++, expiresAt }
              }),
            },
          },
        }
      }
      case "createChat": {
        const { title, placeholderTitle, spaceId, participants, reservedChatId } = input.createChat
        if (reservedChatId != null && !this.reservedChatIds.delete(reservedChatId)) return rpcError(RpcError_Code.BAD_REQUEST, "reservation")
        const chat = this.startChat({
          id: reservedChatId ?? this.nextReservedChatId++,
          ...((title ?? placeholderTitle) != null ? { title: title ?? placeholderTitle } : {}),
          ...(spaceId != null ? { spaceId } : {}),
          participants: participants.flatMap((entry) => entry.userId ?? []),
        }, sessionId)
        const dialog = encodeDialog(chat, this.madeDialog(chat.id), 0)
        return { result: { oneofKind: "createChat", createChat: { chat: this.encodeChat(chat), dialog } } }
      }
      case "createSubthread": {
        const { parentChatId, parentMessageId, title, reservedChatId } = input.createSubthread
        const parent = this.reachable(parentChatId)
        if (!parent) return rpcError(RpcError_Code.CHAT_ID_INVALID, "chat")
        const anchor = parent.messages.get(parentMessageId ?? 0n)
        if (!anchor) return rpcError(RpcError_Code.MESSAGE_ID_INVALID, "message")
        let chat = this.replyThread(anchor)
        if (!chat) {
          // A message that has a thread leaves the reservation as it is.
          if (reservedChatId != null && !this.reservedChatIds.delete(reservedChatId)) return rpcError(RpcError_Code.BAD_REQUEST, "reservation")
          chat = this.startReplyThread(anchor, { id: reservedChatId ?? this.nextReservedChatId++, ...(title != null ? { title } : {}) })
        }
        return {
          result: {
            oneofKind: "createSubthread",
            createSubthread: {
              chat: this.encodeChat(chat),
              dialog: encodeDialog(chat, this.madeDialog(chat.id), this.unreadCount(chat.id)),
              anchorMessage: encodeMessage(anchor, this.selfUserId),
            },
          },
        }
      }
      case "getChats": {
        const chats = Array.from(this.chats.values()).filter(
          (chat) => this.hasAccess(chat.id) && (!chat.parent || this.requireDialog(chat.id).open === true),
        )
        return {
          result: {
            oneofKind: "getChats",
            getChats: {
              dialogs: chats.map((chat) =>
                encodeDialog(chat, this.madeDialog(chat.id), this.unreadCount(chat.id)),
              ),
              chats: chats.map((chat) => this.encodeChat(chat)),
              spaces: Array.from(this.spaces.values(), ({ id, name }) => Space.create({ id, name, date: 1n, seq: this.bucketSeq(`space:${id}`) })),
              users: Array.from(this.users.values()).map(encodeUser),
              messages: chats.flatMap((chat) => {
                const latest = latestMessage(chat)
                return latest ? [encodeMessage(latest, this.selfUserId)] : []
              }),
              folders: [],
            },
          },
        }
      }
      case "getChatParticipants": {
        const chat = this.reachable(input.getChatParticipants.chatId)
        if (!chat) return rpcError(RpcError_Code.BAD_REQUEST, "chat not found")
        return {
          result: {
            oneofKind: "getChatParticipants",
            getChatParticipants: {
              participants: chat.participants.map((userId) => ({ userId, date: 1n })),
              users: chat.participants.flatMap((userId) => {
                const user = this.users.get(userId)
                return user ? [encodeUser(user)] : []
              }),
              groupParticipants: [],
              groups: [],
            },
          },
        }
      }
      case "getSpaceMembers": {
        const { spaceId } = input.getSpaceMembers
        const space = this.spaces.get(spaceId)
        if (!space) return rpcError(RpcError_Code.SPACE_ID_INVALID, "space")
        const member = (id: bigint, userId: bigint) => ({ id, spaceId, userId, date: 1n, canAccessPublicChats: true })
        return {
          result: {
            oneofKind: "getSpaceMembers",
            getSpaceMembers: {
              members: space.members.map((userId) =>
                member(this.memberIds.get(`${spaceId}:${userId}`) ?? OWN_MEMBER_ID, userId),
              ),
              users: space.members.flatMap((userId) => {
                const user = this.users.get(userId)
                return user ? [encodeUser(user)] : []
              }),
              seq: this.bucketSeq(`space:${spaceId}`),
            },
          },
        }
      }
      case "addChatParticipant":
        return this.addChatParticipant(sessionId, input.addChatParticipant)
      case "removeChatParticipant":
        return this.removeChatParticipant(sessionId, input.removeChatParticipant)
      case "searchMessages":
        return this.searchMessages(input.searchMessages)
      case "getThreadSubthreads": {
        const { chatId, offsetId, limit } = input.getThreadSubthreads
        if (!this.reachable(chatId)) return rpcError(RpcError_Code.CHAT_ID_INVALID, "chat")
        // By the link between the two, the newest first. A thread's own ID stands for its link's.
        const threads = this.accountThreads()
          .filter((thread) => thread.chat.parentChatId === chatId && (offsetId == null || thread.chat.id < offsetId))
          .sort((a, b) => (a.chat.id > b.chat.id ? -1 : 1))
          .slice(0, limit ?? 50)
        return {
          result: {
            oneofKind: "getThreadSubthreads",
            getThreadSubthreads: {
              items: threads.map(({ chat }) => ({ id: chat.id, kind: ThreadReferenceKind.REPLY_THREAD, fromChatId: chatId, toChatId: chat.id })),
              chats: threads.map(({ chat }) => chat),
              dialogs: threads.map(({ dialog }) => dialog),
            },
          },
        }
      }
      case "getCommonChats": {
        const { userId, offset, limit = 30 } = input.getCommonChats
        // The latest activity first.
        const threads = this.accountThreads()
          .filter((thread) => thread.participants.includes(userId))
          .sort((a, b) => Number(b.activity - a.activity) || (a.chat.id > b.chat.id ? -1 : 1))
        const start = offset ? threads.findIndex(({ chat }) => chat.id === offset.chatId) + 1 : 0
        const page = threads.slice(start, start + limit)
        const last = page.at(-1)
        return {
          result: {
            oneofKind: "getCommonChats",
            getCommonChats: {
              chats: page.map(({ chat }) => chat),
              dialogs: page.map(({ dialog }) => dialog),
              spaces: [],
              ...(last && start + limit < threads.length ? { nextOffset: { chatId: last.chat.id, date: last.activity } } : {}),
            },
          },
        }
      }
      case "searchUsers": {
        const query = input.searchUsers.query.trim().replace(/^@/, "").toLowerCase()
        if (query.length < 2) return { result: { oneofKind: "searchUsers", searchUsers: { users: [] } } }
        const users = Array.from(this.users.values())
          .filter((user) => user.id !== this.selfUserId && user.firstName.toLowerCase().includes(query))
          .slice(0, Math.min(Math.max(input.searchUsers.limit ?? 20, 1), 20))
          .map(encodeUser)
        return { result: { oneofKind: "searchUsers", searchUsers: { users } } }
      }
      case "searchMessagesGlobal":
        // A server that does not take this search from a web session answers so.
        return this.globalSearch
          ? searchAllChats(input.searchMessagesGlobal, this.accountMessages())
          : rpcError(RpcError_Code.UNAUTHENTICATED, "Not authenticated")
      default:
        return rpcError(
          RpcError_Code.BAD_REQUEST,
          `The server model does not answer ${Method[method] ?? method}`,
        )
    }
  }

  /** The messages of each chat the account can read, newest first. */
  protected accountMessages(): Iterable<Iterable<ModelMessage>> {
    return Array.from(this.chats.values())
      .filter((chat) => this.hasAccess(chat.id))
      .map((chat) => Array.from(chat.messages.values()).reverse())
  }

  /** The threads the account sees, as the server sends them. */
  protected accountThreads(): Array<{ chat: Chat; dialog: Dialog; participants: bigint[]; activity: bigint }> {
    return Array.from(this.chats.values())
      .filter((chat) => this.hasAccess(chat.id))
      .map((chat) => ({
        chat: this.encodeChat(chat),
        dialog: encodeDialog(chat, this.madeDialog(chat.id), this.unreadCount(chat.id)),
        participants: chat.participants,
        activity: latestMessage(chat)?.date ?? chat.createdAt,
      }))
  }

  /**
   * `ADD_CHAT_PARTICIPANT` for a user, as the server answers it: idempotent
   * (an existing participant is answered as it is). Groups are not modelled.
   */
  private addChatParticipant(
    sessionId: number,
    input: { chatId: bigint; userId?: bigint; groupId?: bigint },
  ): RpcOutcome {
    const chat = this.reachable(input.chatId)
    if (!chat) return rpcError(RpcError_Code.BAD_REQUEST, "chat not found")
    if (input.userId == null) return rpcError(RpcError_Code.BAD_REQUEST, "the model adds users only")
    const user = this.users.get(input.userId)
    if (!user) return rpcError(RpcError_Code.BAD_REQUEST, "user not found")
    this.setParticipant(chat.id, input.userId, true, sessionId)
    return {
      result: {
        oneofKind: "addChatParticipant",
        addChatParticipant: {
          participant: { userId: input.userId, date: BigInt(this.now()) },
          users: [encodeUser(user)],
        },
      },
    }
  }

  /** `REMOVE_CHAT_PARTICIPANT`: refused for someone who is not a participant, as the server does. */
  private removeChatParticipant(
    sessionId: number,
    input: { chatId: bigint; userId?: bigint; groupId?: bigint },
  ): RpcOutcome {
    const chat = this.reachable(input.chatId)
    if (!chat) return rpcError(RpcError_Code.BAD_REQUEST, "chat not found")
    if (input.userId == null || !this.setParticipant(chat.id, input.userId, false, sessionId)) {
      return rpcError(RpcError_Code.BAD_REQUEST, "User is not a participant of this chat")
    }
    return { result: { oneofKind: "removeChatParticipant", removeChatParticipant: {} } }
  }

  /**
   * `SEARCH_MESSAGES` in one chat: newest first, older than `offsetId`, words
   * of a query ANDed (case-insensitive substrings), queries ORed, the media
   * filter on `ModelMessage.media` and `hasLink`; `countOnly` counts.
   */
  private searchMessages(input: {
    peerId?: Parameters<typeof inputPeerChatId>[0]
    queries: string[]
    limit?: number
    offsetId?: bigint
    filter?: number
    countOnly?: boolean
  }): RpcOutcome {
    const chatId = inputPeerChatId(input.peerId)
    const chat = this.reachable(chatId)
    if (!chat) return rpcError(RpcError_Code.PEER_ID_INVALID, "peer")
    const queries = input.queries.map((query) => query.toLowerCase().split(/\s+/).filter(Boolean)).filter((words) => words.length > 0)
    const kind = (message: ModelMessage) => message.media?.media.oneofKind
    const filtered = (message: ModelMessage) => {
      switch (input.filter ?? 0) {
        case 1:
          return kind(message) === "photo"
        case 2:
          return kind(message) === "video"
        case 3:
          return kind(message) === "photo" || kind(message) === "video"
        case 4:
          return kind(message) === "document"
        case 5:
          return message.hasLink === true
        case 6:
          return kind(message) === "voice"
        default:
          return true
      }
    }
    const matches = (message: ModelMessage) =>
      filtered(message) &&
      (queries.length === 0 ||
        queries.some((words) => words.every((word) => message.text.toLowerCase().includes(word))))
    const all = Array.from(chat.messages.values())
      .filter(matches)
      .sort((left, right) => (left.id > right.id ? -1 : 1))
    if (input.countOnly) {
      return { result: { oneofKind: "searchMessages", searchMessages: { messages: [], totalCount: all.length } } }
    }
    const limit = Math.min(Math.max(input.limit ?? 50, 1), 100)
    const messages = all
      .filter((message) => input.offsetId == null || message.id < input.offsetId)
      .slice(0, limit)
      .map((message) => encodeMessage(message, this.selfUserId))
    return { result: { oneofKind: "searchMessages", searchMessages: { messages } } }
  }

  private getUpdatesState(sessionId: number, date: bigint | undefined): RpcOutcome {
    const now = this.now()
    const userSeq = this.bucketSeq("user")
    const checkpoint = { date: BigInt(now), updatesFound: false, seq: userSeq }
    if (date == null || date === 0n || date > BigInt(now)) {
      return { result: { oneofKind: "getUpdatesState", getUpdatesState: checkpoint } }
    }
    const since = Number(date)
    const hints: Update[] = []
    for (const chat of this.chats.values()) {
      const bucket = this.bucket(`chat:${chat.id}`)
      if (bucket.seq === 0 || bucket.date < since || !this.hasAccess(chat.id)) continue
      hints.push(this.chatHint(chat.id))
    }
    for (const space of this.spaces.values()) {
      const bucket = this.bucket(`space:${space.id}`)
      if (bucket.seq === 0 || bucket.date < since) continue
      hints.push(
        Update.create({
          update: {
            oneofKind: "spaceHasNewUpdates",
            spaceHasNewUpdates: { spaceId: space.id, updateSeq: bucket.seq },
          },
        }),
      )
    }
    if (hints.length > 0) {
      this.sessions.get(sessionId)?.({ updates: hints, kind: "hint" })
    }
    return {
      result: {
        oneofKind: "getUpdatesState",
        getUpdatesState: { ...checkpoint, updatesFound: hints.length > 0 },
      },
    }
  }

  private getUpdates(input: GetUpdatesInput): RpcOutcome {
    const bucketId = this.resolveBucket(input)
    if (!bucketId) return rpcError(RpcError_Code.PEER_ID_INVALID, "bucket")
    const bucket = this.bucket(bucketId)
    const start = Number(input.startSeq ?? 0n)
    const seqEnd = input.seqEnd && input.seqEnd > 0n ? Number(input.seqEnd) : undefined
    if (start < 0 || (seqEnd != null && seqEnd < start)) {
      return rpcError(RpcError_Code.BAD_REQUEST, "range")
    }
    const pageLimit = Math.min(
      input.limit && input.limit > 0 ? input.limit : this.pageLimit,
      this.pageLimit,
    )
    const bounded = seqEnd == null ? bucket.seq : Math.min(bucket.seq, seqEnd)
    const latestSeq = Math.max(bounded, start)
    const latestDate =
      bucket.entries.find((entry) => entry.seq === latestSeq)?.date ?? bucket.date

    if (latestSeq - start > this.replayLimit) {
      return this.tooLong(latestSeq, latestDate)
    }
    const entries = bucket.entries
      .filter((entry) => entry.seq > start && entry.seq <= bounded)
      .slice(0, pageLimit)
    const hasGap =
      entries.some((entry, index) => entry.seq !== start + index + 1) ||
      (entries.length < pageLimit && start + entries.length < latestSeq)
    if (hasGap) return this.tooLong(latestSeq, latestDate)

    const updates: Update[] = []
    const skippedSequences: SyncSkippedSequence[] = []
    for (const entry of entries) {
      const built = entry.build()
      if (typeof built === "number") {
        skippedSequences.push({ seq: BigInt(entry.seq), reason: built })
      } else {
        updates.push(built)
      }
    }
    if (bucketId === "user" && this.limitsRepeats && !this.mayReplay(start, entries.length)) return rpcError(RpcError_Code.RATE_LIMIT, "replay")
    const last = entries[entries.length - 1]
    const pageSeq = last?.seq ?? start
    const result: GetUpdatesResult = {
      updates,
      seq: BigInt(pageSeq),
      date: BigInt(last?.date ?? 0),
      final: latestSeq <= pageSeq,
      resultType:
        updates.length === 0
          ? GetUpdatesResult_ResultType.EMPTY
          : GetUpdatesResult_ResultType.SLICE,
      skippedSequences,
    }
    const sidecars = updates.length > 0 ? this.sidecars(bucketId, updates) : undefined
    if (sidecars) result.sidecars = sidecars
    return { result: { oneofKind: "getUpdates", getUpdates: result } }
  }

  private readonly replay = { start: 0, high: 0, records: 0, repeats: 0, blockedUntil: 0, touched: 0 }

  /** The main rule of the server's guard against a client that reads one page over and over. */
  private mayReplay(start: number, records: number): boolean {
    const { replay } = this
    const now = this.now()
    if (start > replay.high || now - replay.touched >= 600) Object.assign(replay, { high: start, repeats: 0, records: 0, blockedUntil: 0 })
    replay.touched = now
    if (now < replay.blockedUntil) return false
    if (start !== replay.start) replay.repeats = 0
    else if (replay.records > 0 && (replay.repeats += 1) > 2) {
      replay.blockedUntil = now + 60 * 2 ** Math.min(replay.repeats - 3, 5)
      replay.records = 0
      return false
    }
    Object.assign(replay, { start, records })
    return true
  }

  /** The server encodes a chat with its bucket's current sequence (`encodeChat.ts`). */
  encodeChat(chat: ModelChat) {
    return { ...encodeChat(chat), seq: this.bucket(`chat:${chat.id}`).seq }
  }

  private tooLong(seq: number, date: number): RpcOutcome {
    return {
      result: {
        oneofKind: "getUpdates",
        getUpdates: {
          updates: [],
          seq: BigInt(seq),
          date: BigInt(date),
          final: false,
          resultType: GetUpdatesResult_ResultType.TOO_LONG,
          skippedSequences: [],
        },
      },
    }
  }

  private sidecars(bucketId: BucketId, updates: Update[]): UpdateSidecars | undefined {
    const chatIds = new Set<bigint>()
    const userIds = new Set<bigint>()
    if (bucketId.startsWith("chat:")) {
      chatIds.add(BigInt(bucketId.slice("chat:".length)))
      for (const update of updates) {
        if (update.update.oneofKind === "newMessage" || update.update.oneofKind === "editMessage") {
          const message =
            update.update.oneofKind === "newMessage"
              ? update.update.newMessage.message
              : update.update.editMessage.message
          if (message) userIds.add(message.fromId)
        }
        if (update.update.oneofKind === "participantAdd") userIds.add(update.update.participantAdd.participant?.userId ?? 0n)
      }
    } else if (bucketId === "user") {
      const add = (peer: Peer | undefined) => {
        if (peer?.type.oneofKind === "chat") chatIds.add(peer.type.chat.chatId)
      }
      for (const { update } of updates) {
        if (update.oneofKind === "updateReadMaxId") add(update.updateReadMaxId.peerId)
        if (update.oneofKind === "markAsUnread") add(update.markAsUnread.peerId)
        if (update.oneofKind === "dialogNotificationSettings") add(update.dialogNotificationSettings.peerId)
        if (update.oneofKind === "chatOpen") add(update.chatOpen.dialog?.peer)
        if (update.oneofKind === "userAddedToChat") chatIds.add(update.userAddedToChat.chatId)
      }
    } else {
      return undefined
    }
    const chats = Array.from(chatIds)
      .map((id) => this.reachable(id))
      .filter((chat): chat is ModelChat => chat != null)
    return {
      users: Array.from(userIds)
        .map((id) => this.users.get(id))
        .filter((user): user is ModelUser => user != null)
        .map(encodeUser),
      chats: chats.map((chat) => this.encodeChat(chat)),
      dialogs: chats.flatMap((chat) => {
        const dialog = this.requireDialog(chat.id)
        return dialog.unmade ? [] : [encodeDialog(chat, dialog, this.unreadCount(chat.id))]
      }),
      spaces: [],
      userGroups: [],
    }
  }

  private sendMessage(
    sessionId: number,
    chatId: bigint,
    input: Extract<RpcCall["input"], { oneofKind: "sendMessage" }>["sendMessage"],
  ): RpcOutcome {
    const randomId = input.randomId
    const existing = randomId != null ? this.sentByRandomId.get(randomId) : undefined
    if (existing && randomId != null) {
      // A retry of a committed send: the receipt only (server behavior).
      return {
        result: {
          oneofKind: "sendMessage",
          sendMessage: {
            updates: [
              Update.create({
                update: {
                  oneofKind: "updateMessageId",
                  updateMessageId: { messageId: existing.id, randomId },
                },
              }),
            ],
            addedUserIds: [],
            unaddedUserIds: [],
          },
        },
      }
    }
    const chat = this.requireChat(chatId)
    const message: ModelMessage = {
      id: chat.nextMessageId++,
      chatId,
      fromId: this.selfUserId,
      text: input.message ?? "",
      date: BigInt(sentDate(input.temporarySendDate, this.now())),
      ...(randomId != null ? { randomId } : {}),
      ...(input.replyToMsgId != null ? { replyToMsgId: input.replyToMsgId } : {}),
      reactions: [],
    }
    chat.messages.set(message.id, message)
    if (randomId != null) this.sentByRandomId.set(randomId, message)
    const live = this.journalChat(chatId, (seq, date) =>
      this.newMessageUpdate(chatId, message.id, seq, date),
    )
    // The sending session gets the receipt; the account's other sessions
    // get the message (layer-2 sessions are not published to themselves).
    this.broadcast({ updates: [live], kind: "durable" }, sessionId)
    return {
      result: {
        oneofKind: "sendMessage",
        sendMessage: {
          updates: [
            Update.create({
              update: {
                oneofKind: "updateMessageId",
                updateMessageId: { messageId: message.id, randomId: randomId ?? 0n },
              },
            }),
            live,
          ],
          addedUserIds: [],
          unaddedUserIds: [],
        },
      },
    }
  }

  // ---- Internals ------------------------------------------------------------

  /** Journals the mark in the user bucket; returns the live update, which is sent with no sequence. */
  private setUnreadMark(chatId: bigint, unreadMark: boolean): Update {
    this.requireDialog(chatId).unreadMark = unreadMark
    const update = { oneofKind: "markAsUnread" as const, markAsUnread: { peerId: chatPeer(chatId), unreadMark } }
    this.journal("user", (seq, date) => Update.create({ seq, date: BigInt(date), update }))
    return Update.create({ update })
  }

  /** Advance the read boundary; returns the unsequenced live update, if any. */
  private applyRead(chatId: bigint, maxId: bigint): Update | undefined {
    // Who reads a chat has opened it, which asks for it.
    const dialog = this.madeDialog(chatId)
    // One that gets no further takes away the mark, and is told as that. One that does says nothing of it.
    if (maxId <= dialog.readMaxId) return dialog.unreadMark ? this.setUnreadMark(chatId, false) : undefined
    dialog.readMaxId = maxId
    dialog.unreadMark = false
    const unreadCount = this.unreadCount(chatId)
    const update = (seq?: number, date?: number) =>
      Update.create({
        ...(seq != null ? { seq, date: BigInt(date ?? 0) } : {}),
        update: {
          oneofKind: "updateReadMaxId",
          updateReadMaxId: { peerId: chatPeer(chatId), readMaxId: maxId, unreadCount },
        },
      })
    this.journal("user", (seq, date) => update(seq, date))
    return update()
  }

  private newMessageUpdate(chatId: bigint, messageId: bigint, seq: number, date: number) {
    return this.messageUpdate("newMessage", chatId, messageId, seq, date)
  }

  /**
   * Chat-bucket message records re-read the current message when they are
   * served, as the server's replay does; a deleted one becomes chatSkipPts.
   */
  private messageUpdate(
    kind: "newMessage" | "editMessage",
    chatId: bigint,
    messageId: bigint,
    seq: number,
    date: number,
  ): Update {
    const message = this.chats.get(chatId)?.messages.get(messageId)
    if (!message) {
      return Update.create({
        seq,
        date: BigInt(date),
        update: { oneofKind: "chatSkipPts", chatSkipPts: { chatId } },
      })
    }
    const encoded = encodeMessage(message, this.selfUserId)
    return Update.create({
      seq,
      date: BigInt(date),
      update:
        kind === "newMessage"
          ? { oneofKind: "newMessage", newMessage: { message: encoded } }
          : { oneofKind: "editMessage", editMessage: { message: encoded } },
    })
  }

  /** Append a chat-bucket record; returns the live form built right now. */
  private journalChat(
    chatId: bigint,
    build: (seq: number, date: number) => Update,
  ): Update {
    return this.journal(`chat:${chatId}`, build)
  }

  protected journal<T extends Update | SyncSkippedSequence_Reason>(
    bucketId: BucketId,
    build: (seq: number, date: number) => T,
  ): T {
    const bucket = this.bucket(bucketId)
    const seq = bucket.seq + 1
    const date = this.now()
    bucket.seq = seq
    bucket.date = date
    bucket.entries.push({ seq, date, build: () => build(seq, date) })
    return build(seq, date)
  }

  /** A user-bucket record that brings a chat. A replay leaves it out while the account cannot reach the chat. */
  private journalAccess(chatId: bigint, build: (seq: number, date: number) => Update): Update {
    const live = this.journal("user", build)
    const entry = this.bucket("user").entries.at(-1)!
    const served = entry.build
    entry.build = () => (this.hasAccess(chatId) ? served() : SyncSkippedSequence_Reason.IRRELEVANT_TO_BUCKET)
    return live
  }

  private chatHint(chatId: bigint) {
    return Update.create({
      update: {
        oneofKind: "chatHasNewUpdates",
        chatHasNewUpdates: { chatId, updateSeq: this.bucketSeq(`chat:${chatId}`), peerId: chatPeer(chatId) },
      },
    })
  }

  /** Push a chat's update to the account's sessions, if the account is in the chat. */
  private publish(chatId: bigint, push: ModelPush, exceptSession?: number) {
    if (this.hasAccess(chatId)) this.broadcast(push, exceptSession)
  }

  protected broadcast(push: ModelPush, exceptSession?: number) {
    for (const [id, sink] of this.sessions) {
      if (id !== exceptSession) sink(push)
    }
  }

  private resolveBucket(input: GetUpdatesInput): BucketId | undefined {
    const type = input.bucket?.type
    if (!type) return undefined
    if (type.oneofKind === "user") return "user"
    if (type.oneofKind === "space") {
      return this.spaces.has(type.space.spaceId) ? `space:${type.space.spaceId}` : undefined
    }
    if (type.oneofKind === "chat") {
      const chat = this.reachable(inputPeerChatId(type.chat.peerId))
      return chat && `chat:${chat.id}`
    }
    return undefined
  }

  private bucket(id: BucketId): Bucket {
    let bucket = this.buckets.get(id)
    if (!bucket) {
      bucket = { id, seq: 0, date: 0, entries: [], retainedFrom: 1 }
      this.buckets.set(id, bucket)
    }
    return bucket
  }

  private self() {
    return this.users.get(this.selfUserId)!
  }

  /** The chat, if the account may ask about it. */
  private reachable(chatId: bigint | undefined) {
    return chatId == null || !this.hasAccess(chatId) ? undefined : this.chats.get(chatId)
  }

  private requireChat(chatId: bigint) {
    const chat = this.chats.get(chatId)
    if (!chat) throw new Error(`No chat ${chatId} in the server model`)
    return chat
  }

  requireDialog(chatId: bigint) {
    const dialog = this.dialogs.get(chatId)
    if (!dialog) throw new Error(`No dialog for chat ${chatId} in the server model`)
    return dialog
  }

  /** The dialog, which has its row from here on. */
  private madeDialog(chatId: bigint) {
    const dialog = this.requireDialog(chatId)
    delete dialog.unmade
    return dialog
  }

  private requireMessage(chatId: bigint, messageId: bigint) {
    const message = this.requireChat(chatId).messages.get(messageId)
    if (!message) throw new Error(`No message ${messageId} in chat ${chatId}`)
    return message
  }
}

const compareReactions = (
  left: { userId: bigint; emoji: string },
  right: { userId: bigint; emoji: string },
) =>
  left.userId === right.userId
    ? left.emoji < right.emoji
      ? -1
      : left.emoji > right.emoji
        ? 1
        : 0
    : left.userId < right.userId
      ? -1
      : 1
