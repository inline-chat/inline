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
 * - A deleted message's line goes: the log can be read back.
 *
 * Framework-free; loaded with the content chunk.
 */

import type { MessageRow, RowKey } from "@inline/core-protocol"
import type { UserID } from "@inline/ids"
import { effect, untracked, type Dispose, type ReadSignal } from "@inline/reactive"
import type { ChatWindowState } from "@inline/view/features"
import { spokenBody } from "./message-speech"

export type AnnouncedWindow = Pick<ChatWindowState, "ready" | "atLatest" | "loading" | "failed" | "noAccess">

export type MessageAnnouncerOptions = {
  readonly chat: {
    readonly rowKeys: ReadSignal<readonly RowKey[]>
    readonly window: ReadSignal<AnnouncedWindow>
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
  /** The lines in the log, oldest first, and the message each is about. */
  const lines: { readonly entry: HTMLElement; readonly key?: RowKey }[] = []

  const line = (text: string, key?: RowKey) => {
    const entry = log.ownerDocument.createElement("p")
    entry.textContent = text
    log.append(entry)
    lines.push({ entry, ...(key ? { key } : {}) })
    if (lines.length > KEPT_LINES) lines.shift()!.entry.remove()
  }

  const say = (key: RowKey, message: MessageRow) => {
    if (!firstToSay(message.id)) return
    const body = spokenBody(message, options.textOf ? { text: options.textOf(message) } : {})
    line(message.service ? body : `${options.person(message.fromId)?.name ?? "New message"}: ${body}`, key)
  }

  /** Drop the lines of messages that are gone from the list. */
  const forget = (keys: readonly RowKey[]) => {
    for (let index = lines.length - 1; index >= 0; index--) {
      const { entry, key } = lines[index]!
      if (!key || keys.includes(key)) continue
      entry.remove()
      lines.splice(index, 1)
    }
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
        if (message) untracked(() => say(key, message))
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
      else say(key, message)
    }
  }

  const stop = effect(() => {
    const keys = chat.rowKeys.get()
    const { ready, atLatest, loading, failed, noAccess } = chat.window.get()
    // An empty list that waits for its first page is no empty chat: what comes next is what the chat opens with.
    if (!ready || !atLatest || loading === "initial" || failed || noAccess) return
    untracked(() => {
      forget(keys)
      arrived(keys)
    })
  })

  return () => {
    stop()
    for (const end of waiting.values()) end()
    log.remove()
  }
}
