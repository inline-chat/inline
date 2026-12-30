/**
 * What a chat's message list offers beside the pointer: the keys that move
 * between messages (`message-keys.ts`) and the log a screen reader hears new
 * ones from (`message-announcer.ts`), over one chat's models.
 */

import { createTimeFormatter, userShortName } from "@inline/chat-ui"
import { rowKey, type MessageRow, type MessageRowId, type UserRow } from "@inline/core-protocol"
import type { UserID } from "@inline/ids"
import type { Dispose, ReadSignal, ViewStore } from "@inline/reactive"
import type { ChatModel } from "@inline/view/features"
import { emojiName } from "../emoji/display"
import type { EmojiEngine } from "../emoji/engine"
import { ackLabel, type MessageActionsController } from "../message"
import type { TimelineSurface } from "../timeline"
import { albumOf } from "./albums"
import type { RowTranslation } from "./ChatMessages"
import { announceMessages, type MessageAnnouncerOptions } from "./message-announcer"
import { MessageKeys } from "./message-keys"
import type { MessageSelection } from "./message-selection"
import { spokenMessage } from "./message-speech"

export type MessageReaderOptions = {
  readonly surface: TimelineSurface
  readonly chat: ChatModel
  readonly store: Pick<ViewStore, "peekRow">
  readonly timeZone: string
  readonly clock: MessageAnnouncerOptions["clock"]
  readonly actions: MessageActionsController
  readonly selection: MessageSelection
  readonly translation: RowTranslation
  readonly emojiEngine?: ReadSignal<EmojiEngine | undefined> | undefined
  readonly focusComposer: () => void
  readonly viewerId: UserID
}

/** Attach to a chat's message area and the scroll container in it. */
export const attachMessageReader = (area: HTMLElement, scroller: HTMLElement, options: MessageReaderOptions): Dispose => {
  const { actions, chat, selection, store } = options
  const formatter = createTimeFormatter({ timeZone: options.timeZone })
  const person = (userId: UserID) => {
    const user = store.peekRow(rowKey("user", userId)) as UserRow | undefined
    return user && { name: userShortName(user), bot: user.bot === true }
  }
  const textOf = (message: MessageRow) => options.translation.translationOf(message)?.text ?? message.text

  const labelFor = (rowId: MessageRowId) => {
    const message = store.peekRow(rowKey("message", rowId)) as MessageRow | undefined
    if (!message) return undefined
    const replied = message.replyToMessageId === undefined ? undefined : chat.messageRow(message.replyToMessageId)
    const replyTo = replied && (replied.out ? "you" : person(replied.fromId)?.name)
    const album = albumOf(rowId)?.length
    return spokenMessage({
      message,
      sender: person(message.fromId)?.name,
      formatter,
      text: textOf(message),
      emojiName: (emoji) => emojiName(emoji, options.emojiEngine?.peek()),
      selected: selection.active.peek() && selection.selected.peek().has(rowId),
      ...(message.acks ? { acks: ackLabel(message.acks, (userId) => person(userId)?.name, options.viewerId) } : {}),
      ...(album !== undefined ? { album } : {}),
      ...(replyTo !== undefined ? { replyTo } : {}),
    })
  }

  const detachKeys = new MessageKeys({
    surface: options.surface,
    labelFor,
    openMenu: (rowId) => {
      const anchor = actions.reactionAnchor(rowId, "more")
      if (anchor) actions.openMenu(rowId, anchor, { keyboard: true })
    },
    toggleSelected: (rowId) => {
      if (!selection.active.peek()) return false
      selection.toggle(rowId)
      return true
    },
    focusComposer: options.focusComposer,
  }).attach(scroller)
  const detachLog = announceMessages(area, { chat, person, textOf, clock: options.clock })
  return () => {
    detachLog()
    detachKeys()
  }
}
