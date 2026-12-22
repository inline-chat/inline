/**
 * The reply thread summary under a message (Mac `ReplyThreadSummaryView.swift`).
 * Apart from `headers.ts` because the row plans its content with it at first paint.
 */

import type { RepliesSummary } from "@inline/core-protocol"
import type { ChatID, UserID } from "@inline/ids"

export type RepliesSummaryModel = {
  readonly key: string
  readonly chatId: ChatID
  readonly kind: RepliesSummary["kind"]
  readonly title: string | undefined
  /** "3 replies", "Subthread · 1 message". */
  readonly label: string
  readonly hasUnread: boolean
  /** Up to 3 avatars, newest first. */
  readonly avatars: readonly UserID[]
  /** 30, or 46 with a title. */
  readonly height: number
}

const plural = (count: number, one: string, many: string, locale?: string | readonly string[]): string => {
  let formatted: string
  try {
    formatted = new Intl.NumberFormat(locale as string | string[] | undefined).format(count)
  } catch {
    formatted = String(count)
  }
  return `${formatted} ${count === 1 ? one : many}`
}

/** The summary under a message, or undefined when the Mac would hide it. */
export const repliesSummaryModel = (
  replies: RepliesSummary | undefined,
  locale?: string | readonly string[],
): RepliesSummaryModel | undefined => {
  if (!replies) return undefined
  const title = replies.title?.trim() || undefined
  if (replies.kind === "subthread" && !title) return undefined
  if (replies.kind === "reply" && replies.count <= 0) return undefined
  const label =
    replies.kind === "subthread"
      ? `Subthread · ${plural(replies.count, "message", "messages", locale)}`
      : plural(replies.count, "reply", "replies", locale)
  return {
    key: `replies:${replies.chatId}`,
    chatId: replies.chatId,
    kind: replies.kind,
    title,
    label,
    hasUnread: replies.hasUnread,
    avatars: replies.recentUserIds.slice(0, 3),
    height: title ? 46 : 30,
  }
}
