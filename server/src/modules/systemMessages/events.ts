import type { DbMessage } from "@in/server/db/schema"
import { insertSystemMessage } from "./insert"

const threadBacklinkFallbackText = "Linked from another thread"
const pinnedMessageFallbackText = "Pinned a message"

type InsertSystemEventInput = {
  chatId: number
  actorUserId: number
  date?: Date
}

export async function insertThreadBacklinkSystemMessage(
  input: InsertSystemEventInput & { graphLinkId: bigint; sourceChatId: number; sourceTitle?: string | null },
): Promise<DbMessage> {
  const sourceTitle = normalizedTitle(input.sourceTitle)
  const { message } = await insertSystemMessage({
    chatId: input.chatId,
    actorUserId: input.actorUserId,
    date: input.date,
    fallbackText: sourceTitle ? `Linked from ${sourceTitle}` : threadBacklinkFallbackText,
    // Bookkeeping for the thread graph, not news for the reader: shown, never unread.
    countsAsUnread: false,
    payload: {
      event: {
        oneofKind: "threadBacklink",
        threadBacklink: {
          graphLinkId: input.graphLinkId,
          sourceChatId: BigInt(input.sourceChatId),
          sourceTitle,
        },
      },
    },
  })

  return message
}

function normalizedTitle(title: string | null | undefined): string | undefined {
  const trimmed = title?.trim()
  return trimmed && trimmed.length > 0 ? trimmed : undefined
}

export async function insertPinnedMessageSystemMessage(
  input: InsertSystemEventInput & { pinnedMessageGlobalId: bigint; pinnedMessageId: bigint },
): Promise<DbMessage> {
  const { message } = await insertSystemMessage({
    chatId: input.chatId,
    actorUserId: input.actorUserId,
    date: input.date,
    fallbackText: pinnedMessageFallbackText,
    // Someone pinned something here: worth the reader's attention, as in Telegram.
    countsAsUnread: true,
    payload: {
      event: {
        oneofKind: "pinnedMessage",
        pinnedMessage: {
          pinnedMessageGlobalId: input.pinnedMessageGlobalId,
          pinnedMessageId: input.pinnedMessageId,
        },
      },
    },
  })

  return message
}

export async function insertAutoDeleteSystemMessage(
  input: InsertSystemEventInput & { period: number },
): Promise<DbMessage> {
  const { message } = await insertSystemMessage({
    chatId: input.chatId,
    actorUserId: input.actorUserId,
    date: input.date,
    fallbackText: autoDeleteFallbackText(input.period),
    // A rule that will delete everyone's messages: worth the reader's attention.
    countsAsUnread: true,
    payload: {
      event: {
        oneofKind: "autoDelete",
        autoDelete: { period: input.period },
      },
    },
  })

  return message
}

export function autoDeleteFallbackText(period: number): string {
  if (period <= 0) return "Turned off auto-delete"
  return `Set messages to auto-delete after ${formatAutoDeletePeriod(period)}`
}

export function formatAutoDeletePeriod(period: number): string {
  const days = Math.round(period / 86_400)
  if (days === 1) return "1 day"
  if (days === 7) return "1 week"
  if (days === 30) return "1 month"
  if (days % 7 === 0 && days < 30) return `${days / 7} weeks`
  return `${days} days`
}
