/**
 * Emoji for one signed-in account (`web/src/features/emoji/README.md`): the
 * services (usage, the table that loads on its own, the drawability check)
 * and the composer's `:` suggestions.
 *
 * Recents and the skin tone are kept per account in `localStorage`, under
 * `inline:emoji:<userId>:<Mac key>` (the Mac's keys, `USAGE_KEYS`, after the
 * account prefix), and erased with the account on sign-out
 * (`eraseAccountEmoji`, from the app's erase hook). They name emoji used,
 * never message text.
 *
 * Framework-free; `ShellModel` makes one per session.
 */

import type { UserID } from "@inline/ids"
import type { StorageLike } from "@inline/view"
import { createEmojiServices, createEmojiSuggest, type EmojiServices, type EmojiSuggest } from "../features/emoji"
import { accountEmojiStore } from "./emoji-storage"

export type SessionEmoji = {
  readonly services: EmojiServices
  readonly suggest: EmojiSuggest["suggest"]
}

export const createSessionEmoji = (userId: UserID, storage: StorageLike | undefined): SessionEmoji => {
  const services = createEmojiServices({ store: accountEmojiStore(storage, userId) })
  return { services, suggest: createEmojiSuggest({ services }).suggest }
}
