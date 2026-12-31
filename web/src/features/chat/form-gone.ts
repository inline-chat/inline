/**
 * When the answers in a bot form have nowhere to go any more (`FormAnswers`):
 * the chat is not the account's now, the message was deleted, or the bot
 * closed the form or took it out of its message.
 *
 * Only a chat still held says so. A message that is in no loaded history may
 * be there: its answers stay.
 */

import { type ContentBlock, type MessageRow, type MessageRowId, rowKey } from "@inline/core-protocol"
import type { ChatID, MessageID } from "@inline/ids"
import { type AccountSession, compareMessageIds } from "@inline/view/features"
import type { FormGone } from "../content"

/** Whether an open form with this ID is in the blocks, at any depth. */
const holdsForm = (value: unknown, formId: string): boolean => {
  if (typeof value !== "object" || value === null) return false
  const form = value as Partial<Extract<ContentBlock, { kind: "form" }>>
  if (form.kind === "form") return form.formId === formId && form.closed !== true
  return Object.values(value).some((part) => holdsForm(part, formId))
}

export const formGone =
  (session: Pick<AccountSession, "chats" | "client">): FormGone =>
  (rowId: MessageRowId, formId: string) => {
    const [chatId, messageId] = rowId.split(":") as [ChatID, MessageID | undefined]
    const chat = session.chats.peek(chatId)
    if (!chat || chat.disposed) return false
    const { ready, noAccess, replacedBy, hasOlder, hasNewer } = chat.window.peek()
    if (noAccess || replacedBy) return true
    const { store } = session.client
    const keys = chat.rowKeys.peek()
    const rowOf = (key: (typeof keys)[number]) => store.peekRow(key) as MessageRow | undefined
    if (keys.includes(rowKey("message", rowId))) {
      const row = rowOf(rowKey("message", rowId))
      return row !== undefined && !holdsForm(row.blocks, formId)
    }
    if (!ready || messageId === undefined) return false
    const ids = keys.flatMap((key) => rowOf(key)?.messageId ?? [])
    const [first, last] = [ids[0], ids.at(-1)]
    if (first === undefined || last === undefined) return !hasOlder && !hasNewer
    return (!hasOlder || compareMessageIds(messageId, first) > 0) && (!hasNewer || compareMessageIds(messageId, last) < 0)
  }
