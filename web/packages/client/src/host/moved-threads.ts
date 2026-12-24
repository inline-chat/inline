/**
 * Reply threads made here that are other ones on the server.
 *
 * A reply thread opens at once, under an ID reserved for this device. The
 * server keeps one thread per message: when somebody else started it first,
 * theirs is the one, and what was written in ours goes there in the commit
 * that stores the server's answer. Nothing is left under the old ID then, so
 * this remembers for the session what became of it: a window that shows it
 * goes to the other one, and what still names it (a message sent in the same
 * moment, the last words of a draft) is about the other one.
 */
import type { Intent } from "@inline/core-protocol"
import type { ChatID, MessageID } from "@inline/ids"
import type { InputPeer } from "@inline-chat/protocol/core"
import type { Db } from "../database"
import { DbObjectKind, messageDraftKey, messageKey, type Message, type PendingTransaction } from "../database/models"
import { DbQueryPlanType } from "../database/types"
import { entitiesFromProtocol } from "../queries/rows"
import type { ThreadOwner } from "../realtime/realtime"
import { inThread } from "../realtime/transactions/helpers"
import { purgeChat } from "../realtime/updates/membership"
import { writeDraft } from "./drafts"
import { hostRecordPayload } from "./durable"

type Moved = {
  readonly to: ChatID
  /** That thread had a draft of its own: ours, as last saved, went after it. */
  draft?: { ours?: string }
}

type Unsent = {
  readonly record: PendingTransaction
  readonly context: { chatId: ChatID; peerId?: InputPeer; temporaryMessageId?: MessageID }
}

/** The messages written here that a chat on the server does not have yet, or refused, in the order they were written. */
const unsentTo = (db: Db, chatId: ChatID): Unsent[] =>
  db
    .queryCollection<DbObjectKind.PendingTransaction, PendingTransaction, DbQueryPlanType.Objects>(
      DbQueryPlanType.Objects,
      DbObjectKind.PendingTransaction,
      () => true,
    )
    .flatMap((record) => {
      const payload = hostRecordPayload(record)
      const context = record.type === "send_message" ? record.context : payload?.kind === "mediaSend" ? payload.context : undefined
      return (context as Unsent["context"] | undefined)?.chatId === chatId ? [{ record, context: context as Unsent["context"] }] : []
    })
    .sort((left, right) => left.record.createdAt - right.record.createdAt)

const rowsOf = (sends: readonly Unsent[], chatId: ChatID) =>
  sends.flatMap(({ context }) => (context.temporaryMessageId === undefined ? [] : [messageKey(chatId, context.temporaryMessageId)]))

export class MovedThreads implements ThreadOwner {
  private readonly moved = new Map<ChatID, Moved>()
  /** Where a thread was started that the server would not make. */
  private readonly parents = new Map<ChatID, ChatID>()

  constructor(
    private readonly db: Db,
    private readonly now: () => number,
  ) {}

  to(chatId: ChatID): ChatID | undefined {
    return this.moved.get(chatId)?.to
  }

  /** What to show in place of a chat that is not here any more: the thread it turned out to be, or the chat it was started in. */
  instead(chatId: ChatID): ChatID | undefined {
    return this.to(chatId) ?? this.parents.get(chatId)
  }

  /** Where a message goes: the thread it was written in, or the one that is. */
  inPlace<Context extends { chatId: ChatID; peerId?: InputPeer }>(context: Context): Context {
    const to = this.to(context.chatId)
    return to === undefined ? context : inThread(context, to)
  }

  refused(chatId: ChatID, parentChatId: ChatID) {
    this.parents.set(chatId, parentChatId)
  }

  async read(from: ChatID) {
    await this.db.hydrateObjects(DbObjectKind.Message, rowsOf(unsentTo(this.db, from), from))
  }

  move(from: ChatID, to: ChatID) {
    const { db } = this
    const sends = unsentTo(db, from)
    for (const { record, context } of sends) {
      const payload = record.type === "send_message" ? undefined : hostRecordPayload(record)
      const moved = inThread(context, to)
      db.replace({ ...record, context: payload ? { ...payload, context: moved } : moved })
    }
    let last: Message | undefined
    for (const key of rowsOf(sends, from)) {
      const ref = db.ref(DbObjectKind.Message, key)
      const message = db.get(ref)
      if (!message) continue
      db.delete(ref)
      last = { ...message, id: messageKey(to, message.messageId), chatId: to }
      db.insert(last)
    }
    const chat = db.get(db.ref(DbObjectKind.Chat, to))
    if (last && chat) db.update({ ...chat, lastMsgId: last.messageId, date: last.date })
    this.moved.set(from, { to, ...this.moveDraft(from, to) })
    purgeChat(db, from)
  }

  undo(from: ChatID) {
    this.moved.delete(from)
  }

  private moveDraft(from: ChatID, to: ChatID): Pick<Moved, "draft"> {
    const { db } = this
    const draftOf = (chatId: ChatID) => db.get(db.ref(DbObjectKind.MessageDraft, messageDraftKey({ peerKind: "chat", peerThreadId: chatId })))
    const ours = draftOf(from)
    const joined = draftOf(to) !== undefined
    if (ours) {
      const { text, revision } = ours
      const entities = entitiesFromProtocol(ours.entities)
      writeDraft(db, { chatId: to, text, revision, ...(entities ? { entities } : {}), unseen: { from: "" } }, this.now())
      db.delete(db.ref(DbObjectKind.MessageDraft, ours.id))
    }
    return joined ? { draft: ours ? { ours: ours.text } : {} } : {}
  }

  /** What was meant for a thread that is another one now, about that one. */
  redirect(intent: Intent): Intent {
    if (!("chatId" in intent)) return intent
    const moved = this.moved.get(intent.chatId)
    if (!moved) return intent
    const { to: chatId, draft } = moved
    if (intent.kind === "saveDraft" && draft) {
      const unseen = { from: "", ...(draft.ours === undefined ? {} : { saved: draft.ours }) }
      draft.ours = intent.text
      return { ...intent, chatId, unseen }
    }
    // The draft there has words of its own: they are not sent, so they stay.
    if ((intent.kind === "sendText" || intent.kind === "sendMedia") && draft) return { ...intent, chatId, draftRevision: undefined }
    return { ...intent, chatId }
  }
}
