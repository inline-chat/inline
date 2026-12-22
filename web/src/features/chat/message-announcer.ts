/**
 * Says incoming messages to a screen reader: a hidden log beside the message
 * list gets a line for each message that arrives while the chat shows its
 * newest ones ("Ada: Hello").
 *
 * - Never what was there when the chat opened, older pages, or the viewer's
 *   own messages.
 * - A person's message is said at once. A bot's is said when its text has
 *   been still for a moment: agents write their answers in place.
 * - Many at once (the connection came back) are one line: "12 new messages".
 *
 * Framework-free; loaded with the content chunk.
 */

import type { MessageRow, RowKey } from "@inline/core-protocol"
import type { UserID } from "@inline/ids"
import { effect, untracked, type Dispose, type ReadSignal } from "@inline/reactive"
import { spokenBody } from "./message-speech"

export type MessageAnnouncerOptions = {
  readonly chat: {
    readonly rowKeys: ReadSignal<readonly RowKey[]>
    readonly window: ReadSignal<{ readonly ready: boolean; readonly atLatest: boolean }>
    row(key: RowKey): ReadSignal<MessageRow | undefined>
  }
  readonly person: (userId: UserID) => { readonly name: string; readonly bot: boolean } | undefined
  /** The message's text as the list shows it (its translation). */
  readonly textOf?: (message: MessageRow) => string
  readonly clock: { setTimeout(fn: () => void, ms: number): () => void }
}

/** More than this many at once are counted, not read. */
export const ANNOUNCE_AT_ONCE = 3
/** How long a bot's text must be still before it is said. */
export const BOT_QUIET_MS = 3_000
/** Lines kept in the log: a screen reader can go back over them. */
const KEPT_LINES = 10

/** Said by any pane: a chat shown in two of them is not said twice. */
const said = new Set<string>()
const firstToSay = (rowId: string): boolean => {
  if (said.has(rowId)) return false
  if (said.size >= 200) said.clear()
  said.add(rowId)
  return true
}

const createLog = (doc: Document): HTMLElement => {
  const log = doc.createElement("div")
  log.setAttribute("role", "log")
  log.setAttribute("aria-live", "polite")
  log.setAttribute("aria-label", "New messages")
  Object.assign(log.style, {
    position: "absolute",
    inlineSize: "1px",
    blockSize: "1px",
    overflow: "hidden",
    clipPath: "inset(50%)",
    whiteSpace: "nowrap",
  })
  return log
}

/** Attach the log to `area` (the chat's message area) and fill it as messages arrive. */
export const announceMessages = (area: HTMLElement, options: MessageAnnouncerOptions): Dispose => {
  const { chat, clock } = options
  const log = createLog(area.ownerDocument)
  area.append(log)
  /** The newest message seen; undefined until the chat's first page is here. */
  let newest: bigint | undefined
  const waiting = new Map<RowKey, Dispose>()

  const line = (text: string) => {
    const entry = log.ownerDocument.createElement("p")
    entry.textContent = text
    log.append(entry)
    while (log.childElementCount > KEPT_LINES) log.firstElementChild?.remove()
  }

  const say = (message: MessageRow) => {
    if (!firstToSay(message.id)) return
    const body = spokenBody(message, options.textOf ? { text: options.textOf(message) } : {})
    line(message.service ? body : `${options.person(message.fromId)?.name ?? "New message"}: ${body}`)
  }

  /** Say a bot's message once it stops changing; a deleted one is not said. */
  const sayWhenStill = (key: RowKey) => {
    let cancel: Dispose | undefined
    const end = () => {
      waiting.delete(key)
      cancel?.()
      stop()
    }
    const row = chat.row(key)
    const stop = effect(() => {
      const message = row.get()
      cancel?.()
      cancel = clock.setTimeout(() => {
        end()
        if (message) untracked(() => say(message))
      }, BOT_QUIET_MS)
    })
    waiting.set(key, end)
  }

  const arrived = (keys: readonly RowKey[]) => {
    const seen = newest
    const incoming: { key: RowKey; message: MessageRow }[] = []
    newest ??= 0n
    for (let index = keys.length - 1; index >= 0; index--) {
      const key = keys[index]!
      const message = chat.row(key).peek()
      // The viewer's own, still on its way.
      if (message?.messageId === undefined) continue
      const id = BigInt(message.messageId)
      if (seen !== undefined && id <= seen) break
      if (id > newest) newest = id
      // The first page only says where to count from.
      if (seen === undefined) break
      if (!message.out) incoming.unshift({ key, message })
    }
    if (incoming.length > ANNOUNCE_AT_ONCE) {
      line(`${incoming.length} new messages`)
      return
    }
    for (const { key, message } of incoming) {
      if (options.person(message.fromId)?.bot) sayWhenStill(key)
      else say(message)
    }
  }

  const stop = effect(() => {
    const keys = chat.rowKeys.get()
    const { ready, atLatest } = chat.window.get()
    if (ready && atLatest) untracked(() => arrived(keys))
  })

  return () => {
    stop()
    for (const end of waiting.values()) end()
    log.remove()
  }
}
