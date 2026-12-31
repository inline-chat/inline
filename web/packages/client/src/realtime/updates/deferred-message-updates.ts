import {
  type RpcResult,
  Update,
  type Message as ProtocolMessage,
} from "@inline-chat/protocol/core"
import { chatId, messageId } from "@inline/ids"
import type { Db } from "../../database"
import {
  DbObjectKind,
  messageKey,
  type DeferredUpdate,
  type Message,
} from "../../database/models"
import { DbQueryPlanType } from "../../database/types"
import {
  applyResidentReactionUpdate,
  reactionUpdateTargetKey,
} from "./message-reaction-update"
import {
  applyResidentMessageAttachmentUpdate,
  messageAttachmentUpdateTargetKey,
} from "./message-attachment-update"
import { ackUpdateTargetKey, applyResidentAckUpdate } from "./message-ack-update"
import { liveMessageChanges } from "./live-message-changes"

export type DeferredMessageReplayReport = {
  applied: number
  retained: number
}

const compareDeferredUpdates = (
  left: DeferredUpdate,
  right: DeferredUpdate,
) => {
  if (left.seq != null && right.seq != null && left.seq !== right.seq) {
    return left.seq - right.seq
  }
  if (left.date != null && right.date != null && left.date !== right.date) {
    return left.date - right.date
  }
  return left.id.localeCompare(right.id)
}

export const protocolMessageKey = (
  message: ProtocolMessage,
) => messageKey(chatId(message.chatId), messageId(message.id))

/** The message an update changes something of, without bringing the message. */
export const messageChangeTargetKey = (update: Update) =>
  reactionUpdateTargetKey(update) ?? messageAttachmentUpdateTargetKey(update) ?? ackUpdateTargetKey(update)

export const deferredMessageKeysFromUpdates = (
  updates: readonly Update[],
) =>
  Array.from(
    new Set(
      updates.flatMap((update) => {
        const targetKey = messageChangeTargetKey(update)
        if (targetKey) return [targetKey]
        switch (update.update.oneofKind) {
          case "newMessage":
            return update.update.newMessage.message
              ? [protocolMessageKey(update.update.newMessage.message)]
              : []
          case "editMessage":
            return update.update.editMessage.message
              ? [protocolMessageKey(update.update.editMessage.message)]
              : []
          default:
            return []
        }
      }),
    ),
  )

export const deferredMessageKeysFromRpcResult = (
  result: RpcResult["result"] | undefined,
): string[] => {
  if (!result) return []
  switch (result.oneofKind) {
    case "getChats":
      return result.getChats.messages.map(protocolMessageKey)
    case "getChatHistory":
      return result.getChatHistory.messages.map(protocolMessageKey)
    case "getMessages":
      return result.getMessages.messages.map(protocolMessageKey)
    case "searchMessages":
      return result.searchMessages.messages.map(protocolMessageKey)
    case "getChat":
      return result.getChat.anchorMessage
        ? [protocolMessageKey(result.getChat.anchorMessage)]
        : []
    case "createSubthread":
      return result.createSubthread.anchorMessage
        ? [protocolMessageKey(result.createSubthread.anchorMessage)]
        : []
    case "acknowledgeMessages":
      return deferredMessageKeysFromUpdates(result.acknowledgeMessages.updates)
    case "addReaction":
      return deferredMessageKeysFromUpdates(
        result.addReaction.updates,
      )
    case "deleteMessages":
      return deferredMessageKeysFromUpdates(
        result.deleteMessages.updates,
      )
    case "deleteReaction":
      return deferredMessageKeysFromUpdates(
        result.deleteReaction.updates,
      )
    case "deleteMessageAttachment":
      return deferredMessageKeysFromUpdates(
        result.deleteMessageAttachment.updates,
      )
    case "addSpaceUrlPreviewExclusion":
      return deferredMessageKeysFromUpdates(
        result.addSpaceUrlPreviewExclusion.updates,
      )
    case "editMessage":
      return deferredMessageKeysFromUpdates(
        result.editMessage.updates,
      )
    case "markAsUnread":
      return deferredMessageKeysFromUpdates(
        result.markAsUnread.updates,
      )
    case "readMessages":
      return deferredMessageKeysFromUpdates(
        result.readMessages.updates,
      )
    case "sendMessage":
      return deferredMessageKeysFromUpdates(
        result.sendMessage.updates,
      )
    default:
      return []
  }
}

const applyMessageChange = (db: Db, update: Update) => {
  switch (update.update.oneofKind) {
    case "messageAttachment":
      return applyResidentMessageAttachmentUpdate(db, update)
    case "acknowledgement":
      return applyResidentAckUpdate(db, update)
    default:
      return applyResidentReactionUpdate(db, update)
  }
}

/**
 * Consume only valid, target-matching message payloads. Malformed and future
 * update kinds remain losslessly persisted for a later owner or migration.
 */
export const replayDeferredMessageUpdates = (
  db: Db,
  targetKey: string,
): DeferredMessageReplayReport => {
  const candidates = db
    .queryCollection(
      DbQueryPlanType.Objects,
      DbObjectKind.DeferredUpdate,
      (update) => update.targetKey === targetKey,
    )
    .sort(compareDeferredUpdates)
  const report = { applied: 0, retained: 0 }

  for (const candidate of candidates) {
    if (candidate.payloadType !== "Update") {
      report.retained += 1
      continue
    }
    let update: Update
    try {
      update = Update.fromBinary(candidate.payload)
    } catch {
      report.retained += 1
      continue
    }
    if (messageChangeTargetKey(update) !== targetKey) {
      report.retained += 1
      continue
    }
    if (applyMessageChange(db, update) !== "applied") {
      report.retained += 1
      continue
    }
    db.delete(
      db.ref(DbObjectKind.DeferredUpdate, candidate.id),
    )
    report.applied += 1
  }
  return report
}

/**
 * A server read of a message was just stored. Changes that waited for the
 * message are older than the read, which has them already: they are used up,
 * and what the read says stays, or they could bring back what was undone
 * since. What this connection said while the read was on its way goes on top.
 */
export const settleReadMessage = (
  db: Db,
  read: Message,
  options: { attachments: boolean },
) => {
  const waited = replayDeferredMessageUpdates(db, read.id)
  const stored = db.get(db.ref(DbObjectKind.Message, read.id))
  if (waited.applied > 0 && stored) {
    db.replace({
      ...stored,
      reactions: read.reactions,
      ...(options.attachments ? { attachments: read.attachments } : {}),
    })
  }
  applyLiveMessageChanges(db, read.id)
}

/**
 * An update just stored a message. Its copy is as old as a read's: it waited
 * for the updates before it, or came in a catch-up page. What this connection
 * said since goes on top, or a reaction is lost, or one taken back returns.
 */
export const settleUpdatedMessage = (db: Db, key: string) => {
  replayDeferredMessageUpdates(db, key)
  applyLiveMessageChanges(db, key)
}

const applyLiveMessageChanges = (db: Db, key: string) => {
  for (const update of liveMessageChanges(db, key)) applyMessageChange(db, update)
}

export class DeferredMessageUpdateOwner {
  private readonly detach: () => void

  constructor(private readonly db: Db) {
    this.detach = db.subscribeToResidentChanges((batch) => {
      const keys = new Set<string>()
      for (const change of batch.changes) {
        if (
          change.kind === DbObjectKind.Message &&
          change.object?.kind === DbObjectKind.Message
        ) {
          keys.add(change.object.id)
        }
      }
      // While it closes they stay on disk, for the next time the message is read.
      if (keys.size === 0 || !db.acceptsWrites) return
      db.batch(() => {
        for (const key of keys) {
          replayDeferredMessageUpdates(db, key)
        }
      })
    })
  }

  close() {
    this.detach()
  }
}
