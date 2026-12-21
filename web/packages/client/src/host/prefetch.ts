import { GetChatHistoryMode } from "@inline-chat/protocol/core"
import type { ChatID, MessageID } from "@inline/ids"
import { DbObjectKind, type Chat, type Dialog } from "../database/models"
import { certifiedRangeAt } from "../database/history-coverage"
import type { Db } from "../database"
import { isServerMessageId } from "../queries/rows"
import { sortSidebar } from "../queries/sidebar"
import type { ReplicaView } from "../queries/view"
import type { RealtimeClient } from "../realtime/realtime"
import { getChatHistory } from "../realtime/transactions"
import { inputPeerForChat } from "./peers"
import { historyAnchor } from "./windows"

/** Chats whose newest page is kept on the device: the inbox from the top, then the most recent of all chats. */
export const PREFETCH_CHATS = 12

export type HistoryPrefetchOptions = {
  db: Db
  view: ReplicaView
  realtime: Pick<RealtimeClient, "query" | "connectionState">
  pageSize: number
  onError: (error: unknown) => void
}

/**
 * The newest page of the chats at the top of the sidebar, read before anyone
 * opens them, so opening one shows its messages in the first frame. One
 * request at a time, after a connection has caught up; a chat whose newest
 * page is already on the device costs nothing, and live messages keep it so.
 * Rows go through the same commit as an opened chat's, and memory keeps the
 * bound of a chat with no open window (`pruneInactiveChatMessages`).
 */
export class HistoryPrefetch {
  private running: Promise<void> | undefined
  private stopped = false
  /** Asked for on this connection; a refused chat waits for the next one. */
  private asked = new Set<ChatID>()

  constructor(private readonly options: HistoryPrefetchOptions) {}

  /** A connection was lost: the next one may ask for everything again. */
  reset() {
    this.asked.clear()
  }

  stop() {
    this.stopped = true
  }

  /** Read what is missing now. Resolves when nothing is left to ask for. */
  run(): Promise<void> {
    this.running ??= this.readMissing().finally(() => {
      this.running = undefined
    })
    return this.running
  }

  private async readMissing() {
    const { db, realtime, pageSize } = this.options
    for (;;) {
      // Chosen again before each request: chats move and open while one is in flight.
      if (this.stopped || realtime.connectionState !== "connected") return
      const next = this.chats().find(({ chat, around }) => !this.asked.has(chat.id) && this.isMissing(chat, around))
      if (!next) return
      const { chat, around } = next
      this.asked.add(chat.id)
      const peerId = inputPeerForChat(db, chat.id)
      const half = Math.floor(pageSize / 2)
      try {
        await realtime.query(
          getChatHistory(
            around
              ? {
                  peerId,
                  mode: GetChatHistoryMode.HISTORY_MODE_AROUND,
                  anchorId: around,
                  beforeLimit: half,
                  afterLimit: half,
                  includeAnchor: true,
                }
              : { peerId, mode: GetChatHistoryMode.HISTORY_MODE_LATEST, limit: pageSize },
          ),
        )
      } catch (error) {
        this.options.onError(error)
      }
    }
  }

  /** The chats to keep ready, each with where it opens: around its read marker when the unread start is above the newest page. */
  private chats(): { chat: Chat; around: MessageID | undefined }[] {
    const { view, pageSize } = this.options
    const unreadStart = ({ readMaxId, unreadCount }: Dialog) =>
      readMaxId && (unreadCount ?? 0) > pageSize / 2 ? historyAnchor(readMaxId) : undefined
    const entries = view.all(DbObjectKind.Dialog).map((dialog) => {
      const chat = view.get(DbObjectKind.Chat, dialog.chatId)
      return { dialog, chat, activity: chat?.date ?? 0 }
    })
    const ordered = new Set([...sortSidebar(entries, "inbox", undefined), ...sortSidebar(entries, "all", undefined)])
    return [...ordered].slice(0, PREFETCH_CHATS).flatMap(({ chat, dialog }) => (chat ? [{ chat, around: unreadStart(dialog) }] : []))
  }

  /** The certified run where the chat opens is shorter than its page. Message IDs count up by one in a chat. */
  private isMissing(chat: Chat, around: MessageID | undefined): boolean {
    const { db, pageSize } = this.options
    if (db.fullChatWindows.isActive(chat.id)) return false
    const last = chat.lastMsgId
    if (!isServerMessageId(last)) return false
    const ranges = db.historyCoverage(chat.id)
    const newest = BigInt(last)
    if (around) {
      const firstUnread = BigInt(around) + 1n
      const run = certifiedRangeAt(ranges, firstUnread)
      return !run || (run[1] < newest && run[1] - firstUnread + 1n < BigInt(Math.floor(pageSize / 2)))
    }
    const run = certifiedRangeAt(ranges, newest)
    return !run || (run[0] > 1n && newest - run[0] + 1n < BigInt(pageSize))
  }
}
