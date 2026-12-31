import { DialogNotificationSettings_Mode } from "@inline-chat/protocol/core"
import { MessageSendingStatus, type Message } from "../../database/models"
import { syncBucketId } from "../../realtime/sync/sync-types"
import { bucketKeyFor, type ReplicaSnapshot } from "../core-harness"
import type { ServerModel } from "../server-model"

/**
 * The convergence properties a settled replica must satisfy against the
 * server model. Each property has a stable name, used in reports and to
 * mark known divergences.
 *
 * Checked after `CoreHarness.heal()`: faults removed, a fresh connection
 * opened (discovery and the user bucket ran), the outbox drained and sync
 * idle. Message rows are read back from SQLite, not from memory.
 *
 * | Property | Holds when |
 * | --- | --- |
 * | `messages.set` | Per chat, the replica's server-ID message rows are exactly the model's live messages. |
 * | `messages.text` | Each message's text equals the model's text after every edit. |
 * | `messages.reactions` | Each message's reactions (user, emoji) equal the model's, for messages whose every reaction push reached the client in order (reactions are realtime only on the server; a lost push is unrecoverable by design). |
 * | `messages.acks` | The people who have acked each message are the model's. |
 * | `optimistic.none-stuck` | No row has a temporary (non-positive) ID or a sending/failed status, but a message the server refused while the account was out of the chat, in a chat it is back in: that one can be sent again. |
 * | `optimistic.no-duplicates` | Each message the model's user sent appears exactly once, under its server ID. |
 * | `outbox.empty` | No pending or failed intent remains, but those of such messages. |
 * | `access.purged` | Of a chat the account was removed from, the replica holds nothing: no chat, dialog, message or cursor. The other chat properties are for chats it can reach. Not when the user bucket was pruned and the chat came without its dialog: no list has it, so nothing says it is gone. |
 * | `dialog.listed` | A chat the account can reach has its dialog, which is its place in the lists. |
 * | `dialog.readMaxId` | The dialog's read boundary equals the model's. |
 * | `dialog.unread` | The dialog's unread count equals the model's. |
 * | `dialog.unreadMark` | The dialog is marked as unread when the model's is. |
 * | `dialog.open` | The dialog is in the sidebar when it is in the model's. |
 * | `dialog.archived` | The dialog is archived when the model's is. |
 * | `chat.space` | The chat and its dialog, which lists go by, are in the space the model's chat is in, or in none. |
 * | `people.set` | Where the replica says it holds everybody who is in a chat or a space, it does, and nobody else. |
 * | `chat.lastMsgId` | The chat's last message is the model's newest live message (or such a refused one). |
 * | `chat.date` | The chat's date is that message's, which lists order by. The server sends the day the chat was made. |
 * | `chat.title` | The chat's title equals the model's. |
 * | `chat.pins` | The chat's pinned messages are the model's. One whose message never reached this device can be left when older history went: the chat's view asks for it and finds out. |
 * | `cursor.not-ahead` | No bucket cursor is beyond the model's sequence for that bucket. |
 * | `members.set` | Per space, the replica's members (user and membership generation) are exactly those the space bucket's events build through the replica's space cursor. |
 * | `dialog.notificationMode` | The dialog's notification mode equals the model's (the user bucket is caught up after healing). |
 * | `deferred.retained` | Every user-bucket record at or below the replica's user cursor that the client has no model for (`agentSettings`) is stored for replay (invariant 7). Not after the user bucket was pruned: its snapshot has no such records. |
 * | `resident.durable` | Every message in memory has the same text in SQLite (invariant 1). |
 * | `durable.flushed` | Every accepted write reached SQLite. |
 */

export type Divergence = {
  property: string
  chatId?: string
  detail: string
  /** Set when this divergence matches a recorded, already-reported bug. */
  knownBug?: string
}

export type CompareContext = {
  /** `${chatId}:${messageId}` of messages whose reaction state is unverifiable. */
  unverifiableReactions: ReadonlySet<string>
  /** The server dropped user-bucket records the client may not have had. */
  userPruned?: boolean
}

const isServerId = (message: Message) => {
  try {
    return BigInt(message.messageId) > 0n
  } catch {
    return false
  }
}

const reactionKey = (userId: bigint | string, emoji: string) => `${userId}:${emoji}`

export const compareReplica = (
  model: ServerModel,
  replica: ReplicaSnapshot,
  context: CompareContext,
): Divergence[] => {
  const divergences: Divergence[] = []
  const add = (divergence: Divergence) => divergences.push(divergence)

  if (replica.flushError !== undefined) {
    add({ property: "durable.flushed", detail: String(replica.flushError) })
  }

  /** The account lost the chat and could not be told. */
  const untold = (chatId: string) =>
    context.userPruned === true &&
    replica.chats.some((chat) => chat.id === chatId) &&
    !replica.dialogs.some((dialog) => dialog.chatId === chatId)
  /** Refused while the account was out of the chat, and there to be sent again now that it is back. */
  const refused = replica.messages.filter(
    (message) =>
      message.status === MessageSendingStatus.Failed &&
      message.randomId != null &&
      model.refusedSends.has(message.randomId) &&
      (model.hasAccess(BigInt(message.chatId)) || untold(message.chatId)),
  )

  for (const message of replica.messages) {
    if (refused.includes(message)) continue
    const id = BigInt(message.messageId)
    if (id <= 0n || message.status === MessageSendingStatus.Sending || message.status === MessageSendingStatus.Failed) {
      add({
        property: "optimistic.none-stuck",
        chatId: message.chatId,
        detail: `row ${message.id} status=${message.status ?? "none"} text=${JSON.stringify(message.message)}`,
      })
    }
  }

  const kept = new Set(refused.map((message) => message.randomId))
  const left = replica.pendingTransactions.filter(
    (record) =>
      !(record.type === "send_message" && record.status === "failed" && kept.delete((record.context as { randomId?: bigint }).randomId)),
  )
  if (left.length > 0 || kept.size > 0) {
    add({
      property: "outbox.empty",
      detail: left
        .map((record) => `${record.type}:${record.status}`)
        .concat(Array.from(kept, (randomId) => `refused message ${randomId} cannot be sent again`))
        .join(", "),
    })
  }

  for (const chat of model.chats.values()) {
    const chatId = String(chat.id)
    if (!model.hasAccess(chat.id)) {
      if (untold(chatId)) continue
      const left = {
        chats: replica.chats.filter((row) => row.id === chatId).length,
        dialogs: replica.dialogs.filter((row) => row.chatId === chatId).length,
        messages: replica.messages.filter((row) => row.chatId === chatId).length,
        cursors: replica.buckets.filter((row) => row.id === syncBucketId(bucketKeyFor(`chat:${chat.id}`))).length,
      }
      if (Object.values(left).some((count) => count > 0)) add({ property: "access.purged", chatId, detail: JSON.stringify(left) })
      continue
    }
    const state = model.chatState(chat.id)
    const rows = replica.messages.filter(
      (message) => message.chatId === chatId && isServerId(message),
    )
    const rowsById = new Map(rows.map((row) => [BigInt(row.messageId), row]))
    const modelIds = new Set(state.messages.map((message) => message.id))

    const missing = state.messages.filter((message) => !rowsById.has(message.id))
    const extra = rows.filter((row) => !modelIds.has(BigInt(row.messageId)))
    if (missing.length > 0 || extra.length > 0) {
      add({
        property: "messages.set",
        chatId,
        detail:
          `missing [${missing.map((message) => message.id).join(",")}]` +
          ` extra [${extra.map((row) => row.messageId).join(",")}]`,
      })
    }

    for (const message of state.messages) {
      const row = rowsById.get(message.id)
      if (!row) continue
      if ((row.message ?? "") !== message.text) {
        add({
          property: "messages.text",
          chatId,
          detail: `message ${message.id}: replica ${JSON.stringify(row.message)} model ${JSON.stringify(message.text)}`,
        })
      }
      if (!context.unverifiableReactions.has(`${chatId}:${message.id}`)) {
        const replicaReactions = (row.reactions?.reactions ?? [])
          .map((reaction) => reactionKey(reaction.userId, reaction.emoji))
          .sort()
        const modelReactions = message.reactions
          .map((reaction) => reactionKey(reaction.userId, reaction.emoji))
          .sort()
        if (replicaReactions.join("|") !== modelReactions.join("|")) {
          add({
            property: "messages.reactions",
            chatId,
            detail: `message ${message.id}: replica [${replicaReactions}] model [${modelReactions}]`,
          })
        }
      }
      const replicaAcks = (row.acks ?? []).filter(({ cleared }) => !cleared).map(({ userId }) => userId).sort()
      const modelAcks = message.acks.map(String).sort()
      if (replicaAcks.join("|") !== modelAcks.join("|")) {
        add({ property: "messages.acks", chatId, detail: `message ${message.id}: replica [${replicaAcks}] model [${modelAcks}]` })
      }
      if (message.randomId != null) {
        const copies = replica.messages.filter(
          (candidate) =>
            candidate.chatId === chatId &&
            (BigInt(candidate.messageId) === message.id || candidate.randomId === message.randomId),
        )
        if (copies.length !== 1) {
          add({
            property: "optimistic.no-duplicates",
            chatId,
            detail: `sent message ${message.id} has ${copies.length} rows`,
          })
        }
      }
    }

    const chatRow = replica.chats.find((candidate) => candidate.id === chatId)
    const replicaLast = chatRow?.lastMsgId == null ? undefined : BigInt(chatRow.lastMsgId)
    const lastRefused = refused.some((message) => message.chatId === chatId && message.messageId === chatRow?.lastMsgId)
    if (replicaLast !== state.lastMsgId && !lastRefused) {
      add({
        property: "chat.lastMsgId",
        chatId,
        detail: `replica ${replicaLast ?? "none"} model ${state.lastMsgId ?? "none"}`,
      })
    }

    // The row's date is its last message's: the chat's place in a list by activity.
    if (state.lastDate != null && BigInt(chatRow?.date ?? 0) !== state.lastDate && !lastRefused) {
      add({ property: "chat.date", chatId, detail: `replica ${chatRow?.date ?? "none"} model ${state.lastDate}` })
    }

    if (chatRow && chatRow.title !== state.title) {
      add({ property: "chat.title", chatId, detail: `replica ${JSON.stringify(chatRow.title)} model ${JSON.stringify(state.title)}` })
    }

    const pins = (chatRow?.pinnedMessageIds ?? []).filter((id) => state.pins.includes(BigInt(id)) || rowsById.has(BigInt(id))).join(",")
    if (pins !== state.pins.join(",")) {
      add({ property: "chat.pins", chatId, detail: `replica [${pins}] model [${state.pins.join(",")}]` })
    }

    const dialog = replica.dialogs.find((candidate) => candidate.chatId === chatId)
    if (!dialog) add({ property: "dialog.listed", chatId, detail: "no dialog" })
    if (state.open != null && (dialog?.open ?? false) !== state.open) {
      add({ property: "dialog.open", chatId, detail: `replica ${dialog ? dialog.open : "no dialog"} model ${state.open}` })
    }
    const archived = model.requireDialog(chat.id).archived ?? false
    if ((dialog?.archived ?? false) !== archived) {
      add({ property: "dialog.archived", chatId, detail: `replica ${dialog?.archived ?? false} model ${archived}` })
    }
    const spaces = [chatRow, dialog].flatMap((row) => (row ? [row.spaceId == null ? "none" : String(row.spaceId)] : []))
    const space = String(chat.spaceId ?? "none")
    if (spaces.some((id) => id !== space)) {
      add({ property: "chat.space", chatId, detail: `replica chat and dialog ${spaces.join(" and ")} model ${space}` })
    }
    if (chatRow?.participantRosterComplete) {
      const people = replica.participants.filter((row) => row.chatId === chatId).map((row) => String(row.userId)).sort().join(",")
      const expected = chat.participants.map(String).sort().join(",")
      if (people !== expected) add({ property: "people.set", chatId, detail: `replica [${people}] model [${expected}]` })
    }
    const replicaRead = dialog?.readMaxId == null ? 0n : BigInt(dialog.readMaxId)
    const replicaUnread = dialog?.unreadCount ?? 0
    if (replicaRead !== state.readMaxId) {
      add({
        property: "dialog.readMaxId",
        chatId,
        detail: `replica ${replicaRead} model ${state.readMaxId}`,
      })
    }
    const modelMode = model.dialogs.get(chat.id)?.notificationMode
    const expectedMode =
      modelMode === DialogNotificationSettings_Mode.ALL
        ? "all"
        : modelMode === DialogNotificationSettings_Mode.MENTIONS
          ? "mentions"
          : modelMode === DialogNotificationSettings_Mode.NONE
            ? "none"
            : undefined
    if (dialog?.notificationMode !== expectedMode) {
      add({
        property: "dialog.notificationMode",
        chatId,
        detail: `replica ${dialog?.notificationMode ?? "global"} model ${expectedMode ?? "global"}`,
      })
    }
    const marked = model.requireDialog(chat.id).unreadMark ?? false
    if ((dialog?.unreadMark ?? false) !== marked) {
      add({ property: "dialog.unreadMark", chatId, detail: `replica ${dialog?.unreadMark ?? false} model ${marked}` })
    }
    if (replicaUnread !== state.unreadCount) {
      add({
        property: "dialog.unread",
        chatId,
        detail: `replica ${replicaUnread} model ${state.unreadCount} (readMaxId replica ${replicaRead} model ${state.readMaxId})`,
      })
    }
  }

  for (const bucketId of model.bucketIds()) {
    const id = syncBucketId(bucketKeyFor(bucketId))
    const cursor = replica.buckets.find((bucket) => bucket.id === id)?.seq ?? 0
    const modelSeq = model.bucketSeq(bucketId)
    if (cursor > modelSeq) {
      add({ property: "cursor.not-ahead", detail: `${id}: replica ${cursor} model ${modelSeq}` })
    }
    if (bucketId.startsWith("space:")) {
      const spaceId = BigInt(bucketId.slice("space:".length))
      const expected = model.spaceMembersThrough(spaceId, cursor)
      const stored = new Map(
        replica.spaceMembers
          .filter((member) => BigInt(member.spaceId) === spaceId && BigInt(member.userId) !== model.selfUserId)
          .map((member) => [BigInt(member.userId), BigInt(member.memberId)]),
      )
      const describe = (members: Map<bigint, bigint>) =>
        Array.from(members)
          .sort(([left], [right]) => (left < right ? -1 : 1))
          .map(([userId, memberId]) => `${userId}#${memberId}`)
          .join(",")
      if (describe(expected) !== describe(stored)) {
        add({
          property: "members.set",
          detail: `${id}@${cursor}: replica [${describe(stored)}] model [${describe(expected)}]`,
        })
      }
      if (replica.spaces.some((space) => space.id === String(spaceId) && space.memberRosterComplete)) {
        const people = replica.spaceMembers.filter((row) => BigInt(row.spaceId) === spaceId).map((row) => String(row.userId)).sort().join(",")
        const members = (model.spaces.get(spaceId)?.members ?? []).map(String).sort().join(",")
        if (people !== members) add({ property: "people.set", detail: `${id}: replica [${people}] model [${members}]` })
      }
    }
    if (bucketId === "user" && !context.userPruned) {
      const expected = model
        .journalKinds(bucketId)
        .filter((entry) => entry.kind === "agentSettings" && entry.seq <= cursor)
        .map((entry) => entry.seq)
      const stored = new Set(
        replica.deferredUpdates
          .filter((update) => update.updateType === "agentSettings")
          .map((update) => update.seq),
      )
      const lost = expected.filter((seq) => !stored.has(seq))
      if (lost.length > 0) {
        add({
          property: "deferred.retained",
          detail: `${id}: records [${lost.join(",")}] passed by the cursor but not stored`,
        })
      }
    }
  }

  const durableText = new Map(replica.messages.map((message) => [message.id, message.message]))
  for (const message of replica.residentMessages) {
    if (!durableText.has(message.id) || durableText.get(message.id) !== message.message) {
      add({
        property: "resident.durable",
        chatId: message.chatId,
        detail: `resident ${message.id} ${JSON.stringify(message.message)} durable ${
          durableText.has(message.id) ? JSON.stringify(durableText.get(message.id)) : "absent"
        }`,
      })
    }
  }

  return divergences
}
