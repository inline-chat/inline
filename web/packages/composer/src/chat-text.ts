import type { MessageID } from "@inline/ids"
import type { DocState } from "./model"

/**
 * The newest text of one chat in this window.
 *
 * The stored draft is behind it while a save or a send is on its way, and a
 * composer that started from it then would bring back sent words, or save an
 * older text over a newer one. So the composers of a chat share one of these:
 * the next one goes on exactly where the last one was left, and a message
 * refused late joins the text that is newest by then. Once everything is
 * answered and no composer shows the chat, the stored draft is the newest
 * text and nothing is kept here.
 */
export type ChatText = {
  /** The composers that show the chat now, the newest last. */
  readonly shown: ShownComposer[]
  /** What the last composer was left with, until all it saved and sent is answered. */
  left: DraftState | undefined
  /** Saves, sends and late pastes on their way. */
  waiting: number
  /** The saves among them that the stored draft does not show yet (not those of an empty text), */
  saves: readonly SavedDraft[]
  /** and how many of them are sends. */
  sends: number
}

/** A composer's draft and what it knows of the stored one: all the next composer needs to go on with it. */
export type DraftState = {
  readonly doc: DocState
  /** The revision last saved; `doc` is unsaved when it has another. */
  readonly saved: number
  readonly synced: number
  readonly own: readonly SavedDraft[]
  readonly stored: number | null | undefined
  /** The text from before the store answered, and what was saved on top of it. */
  readonly from: string
  readonly savedUnseen: readonly string[]
  readonly returned: string
}

export type SavedDraft = { readonly revision: number; readonly text: string }

/** The part of a composer the others of its chat use. */
export type ShownComposer = {
  state(): DraftState
  /** Go on with the text of another composer of the chat; false when this one has newer. */
  goOn(newest: DraftState): boolean
  /** The core committed a send made from `revision`, and dropped the stored draft with it. */
  consumed(revision: number): void
  /** Text that has no other place: back in front of what was typed since. */
  putBack(text: DocState, refused?: Refused): void
}

export type Refused = { readonly replyTo: { messageId: MessageID } | undefined; readonly reason: string | undefined }

export const createChatText = (): ChatText => ({ shown: [], left: undefined, waiting: 0, saves: [], sends: 0 })
