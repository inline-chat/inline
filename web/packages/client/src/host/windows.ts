/**
 * Chat windows for `chatWindow` subscriptions, built on the replica's
 * `FullChatWindowState` (one contiguous window per chat, shared by every
 * subscription to that chat) and the existing history transaction.
 *
 * - Opening reads the local window first, so rows on the device arrive in the
 *   subscription's first result, then refreshes from the server in the
 *   background.
 * - While connected, an older or newer page comes from local rows only
 *   inside the certified range next to the window (core.md invariant 5);
 *   anything else comes from the server, so a local page never stitches
 *   cached rows across a hole. Offline, local pages are used.
 * - The window resource's edges (`hasOlder`, `hasNewer`, `atLatest`) are
 *   computed from the stored coverage in `queries/compute.ts`.
 * - A server result for a window that has since moved is discarded by the
 *   replica's window intent versions.
 */
import type { WindowAnchor, WindowResource } from "@inline/core-protocol"
import {
  compareInlineIds,
  messageId as makeMessageId,
  type ChatID,
  type MessageID,
} from "@inline/ids"
import { Log } from "@inline/log"
import type { Db } from "../database"
import { certifiedRangeAt, HISTORY_TOP, isCertified } from "../database/history-coverage"
import { compareMessagesByWindow, messageWindowCursor } from "../database/message-window"
import { DbObjectKind, messageKey, type Message, type MessageKey } from "../database/models"
import type { RealtimeClient } from "../realtime/realtime"
import {
  getMessages,
  queryChatHistory,
  GetChatHistoryMode,
  type GetChatHistoryContext,
} from "../realtime/transactions"
import { isServerMessageId, keepMessages } from "../queries/rows"
import { isRefused } from "../realtime/refused"
import { changeRevision, wasPurgedSince } from "../realtime/updates/account-context"
import { chatBucketId } from "../realtime/updates/membership"
import { dialogForChat, inputPeerForChat } from "./peers"

/** The message to ask history around for a read marker. A marker of 0 (nothing read) is no message: the server refuses it. */
export const historyAnchor = (readMaxId: MessageID): MessageID => (BigInt(readMaxId) > 0n ? readMaxId : makeMessageId(1))

export type EnsureRange = "older" | "newer" | "latest" | { around: MessageID }

type Loading = WindowResource["loading"]

type WindowEntry = {
  refs: number
  /** Operations in flight, by kind; the resource shows the most relevant. */
  loading: Map<Exclude<Loading, "none">, number>
  /** An older load found no rows below the window (see `windowEdges`). */
  olderExhausted: boolean
  /** The server refused the page that would have given an empty window its rows. */
  failed: boolean
  /** The server's last answer: the account cannot reach the chat. */
  refused: boolean
  /** The purges when the server last let the account in (at first, when the window opened). A later one of this chat ended that. */
  purges: number
  /** The end whose page, asked for last, never came, and the row that end had: with another one there, rows came after all. */
  failedEdge: { edge: "older" | "newer"; at: MessageKey | undefined } | undefined
  /** `ensure` work in flight, by range, so a repeated request joins it. */
  ensuring: Map<string, Promise<void>>
  /** The server's newest page is in flight: the window intent it will answer (a later intent makes it void). */
  latestPage: number | undefined
  /** Server reads of the rows it shows in flight. */
  reading: number
  /** The window is on its way to a message only the server has (`reach`). */
  reaching: { messageId: MessageID; stay: () => void; end: () => void } | undefined
}

/** Without a connection for this long, a window on its way to a message stays where it is. Offline it does at once. */
const UNREACHABLE_AFTER_MS = 5_000

export type ChatWindowsOptions = {
  db: Db
  realtime: RealtimeClient
  pageSize: number
  logger: Log
  /** The device has no network: nothing is on its way. */
  offline: () => boolean
  /** What to show in place of a chat that is not here any more (`MovedThreads`). */
  instead: (chatId: ChatID) => ChatID | undefined
  /** Window state changed in a way the replica does not notify. */
  onChange: (chatId: ChatID) => void
  /** Read the chat itself (title, dialog, pins). Nothing to do while it is being read. */
  readChat: (chatId: ChatID) => void
  /** Keep bounded local work visible to `CoreHost.idle()`. */
  track: <T>(task: Promise<T>) => Promise<T>
}

export class ChatWindows {
  private readonly windows = new Map<ChatID, WindowEntry>()

  constructor(private readonly options: ChatWindowsOptions) {}

  /** `noAccess` and `replacedBy` count only for a chat that is not stored: what is on the device shows. */
  state(chatId: ChatID): Pick<WindowResource, "loading" | "failedEdge" | "replacedBy"> & { olderExhausted: boolean; failed: boolean; noAccess: boolean } {
    const entry = this.windows.get(chatId)
    const replacedBy = this.options.instead(chatId)
    const instead = replacedBy === undefined ? {} : { replacedBy }
    if (!entry) return { loading: "none", olderExhausted: false, failed: false, noAccess: false, ...instead }
    const loading: Loading = entry.loading.has("initial")
      ? "initial"
      : entry.loading.has("older")
        ? "older"
        : entry.loading.has("newer")
          ? "newer"
          : "none"
    const failedEdge = this.failedEdge(chatId, entry)
    return {
      loading,
      olderExhausted: entry.olderExhausted,
      // Rows that arrived since (a new message, a local send) are something to show.
      failed: entry.failed && loading === "none" && this.options.db.fullChatWindows.keys(chatId).length === 0,
      noAccess: entry.refused || wasPurgedSince(this.options.db, chatBucketId(chatId), entry.purges),
      ...(failedEdge && loading === "none" ? { failedEdge } : {}),
      ...instead,
    }
  }

  /**
   * Take a reference on a chat's window and load it. Resolves once the local
   * window is in memory, with the read boundary to show.
   */
  async open(chatId: ChatID, anchor: WindowAnchor): Promise<{ unreadBoundary?: MessageID }> {
    const { db } = this.options
    const readMaxId = dialogForChat(db, chatId)?.readMaxId
    const boundary = readMaxId ? { unreadBoundary: readMaxId } : {}
    const existing = this.windows.get(chatId)
    if (existing) {
      existing.refs += 1
      return boundary
    }
    this.windows.set(chatId, {
      refs: 1,
      loading: new Map(),
      olderExhausted: false,
      failed: false,
      refused: false,
      purges: changeRevision(db),
      failedEdge: undefined,
      ensuring: new Map(),
      latestPage: undefined,
      reading: 0,
      reaching: undefined,
    })
    db.activateResidentMessageWindow(chatId)
    let around: MessageID | undefined
    if (typeof anchor === "object") {
      around = anchor.around
    } else if (anchor === "unread") {
      const lastMsgId = db.get(db.ref(DbObjectKind.Chat, chatId))?.lastMsgId
      if (readMaxId && lastMsgId && compareInlineIds(readMaxId, lastMsgId) < 0) {
        around = historyAnchor(readMaxId)
      }
    }
    await this.load(chatId, () => (around ? this.loadAround(chatId, around, true) : this.loadLatest(chatId, false)))
    return boundary
  }

  close(chatId: ChatID) {
    const entry = this.windows.get(chatId)
    if (!entry) return
    entry.refs -= 1
    if (entry.refs > 0) return
    this.windows.delete(chatId)
    entry.reaching?.end()
    this.options.db.releaseResidentMessageWindow(chatId)
  }

  closeAll() {
    for (const [chatId, entry] of Array.from(this.windows)) {
      this.windows.delete(chatId)
      entry.reaching?.end()
      this.options.db.releaseResidentMessageWindow(chatId)
    }
  }

  /**
   * Load more of a window. A request for a range that is already loading
   * joins that load, and one for a range already in the window (the latest
   * end when the window is at latest, an anchor already shown) does nothing:
   * the timeline may ask more than once.
   */
  ensure(chatId: ChatID, range: EnsureRange): Promise<void> {
    const entry = this.windows.get(chatId)
    if (!entry) return Promise.resolve()
    const { db } = this.options
    if (typeof range === "object" && entry.reaching?.messageId === range.around) return Promise.resolve()
    if (range === "latest") entry.reaching?.stay()
    if (range === "latest" && !entry.failed && db.fullChatWindows.isAtLatest(chatId)) {
      this.proveLatest(chatId, entry)
      return entry.ensuring.get("latest") ?? Promise.resolve()
    }
    if (
      typeof range === "object" &&
      db.fullChatWindows.contains(chatId, messageKey(chatId, range.around))
    ) {
      return Promise.resolve()
    }
    // The page a request names: "older" from the current oldest row is one
    // page, and "older" after that page has landed is the next one.
    const messages = this.windowMessages(chatId)
    const key =
      typeof range === "object"
        ? `around:${range.around}`
        : range === "older"
          ? `older:${messages.at(0)?.id ?? ""}`
          : range === "newer"
            ? `newer:${messages.at(-1)?.id ?? ""}`
            : range
    const inFlight = entry.ensuring.get(key)
    if (inFlight) return inFlight
    const task = (async () => {
      if (range === "latest") return this.load(chatId, () => this.loadLatest(chatId, true))
      if (typeof range === "object") return this.load(chatId, () => this.loadAround(chatId, range.around))
      if (range === "older") return this.loadOlder(chatId)
      return this.loadNewer(chatId)
    })().finally(() => {
      if (entry.ensuring.get(key) === task) entry.ensuring.delete(key)
    })
    entry.ensuring.set(key, task)
    return task
  }

  /**
   * A new connection. Sync brings the messages, edits and deletes that were
   * missed, but reactions are only ever pushed: a window reads the messages
   * it has again. One whose own page is on its way needs nothing more, as
   * this connection answers it.
   */
  reconnected() {
    this.retryFailed()
    for (const [chatId, entry] of this.windows) {
      if (entry.reading === 0 && !entry.loading.has("initial")) void this.readAgain(chatId, entry)
    }
  }

  /** Newest first, a page at a time. The window itself does not change. */
  private async readAgain(chatId: ChatID, entry: WindowEntry) {
    const { db, realtime, pageSize, logger } = this.options
    const ids = this.windowMessages(chatId).flatMap(({ messageId }) => (isServerMessageId(messageId) ? messageId : []))
    entry.reading += 1
    try {
      for (let end = ids.length; end > 0 && this.windows.get(chatId) === entry; end -= pageSize) {
        const messageIds = ids.slice(Math.max(0, end - pageSize), end)
        await realtime.query(getMessages({ peerId: inputPeerForChat(db, chatId), messageIds, again: true }))
      }
    } catch (error) {
      logger.debug("window.read_again.failed", { error })
    } finally {
      entry.reading -= 1
    }
  }

  /** Windows ask again for the page that never came. One at an end leaves the window where it is. */
  private retryFailed() {
    for (const [chatId, entry] of this.windows) {
      // Rows that came since show the chat: going to latest now would move its reader.
      if (entry.failed && this.windowMessages(chatId).length > 0) entry.failed = false
      const range = entry.failed ? "latest" : this.failedEdge(chatId, entry)
      if (range) void this.options.track(this.ensure(chatId, range))
    }
  }

  /** Whether more than one subscription (a second browser window) shows the chat. */
  shared(chatId: ChatID) {
    return (this.windows.get(chatId)?.refs ?? 0) > 1
  }

  /**
   * Release the window's rows outside `keep` (`keepMessages`) from memory, as
   * the UI trims what it renders. The rows stay on disk and coverage is
   * untouched: trimming memory is not losing history, and a later page reads
   * them back.
   */
  trim(chatId: ChatID, keep: { from?: MessageID; to?: MessageID }) {
    const entry = this.windows.get(chatId)
    if (!entry) return
    const { db } = this.options
    const members = this.windowMessages(chatId)
    const kept = keepMessages(members, keep)
    if (!kept || kept.length === members.length) return
    const dropped = (outside: (id: MessageID) => boolean) =>
      members.some(({ messageId: id }) => isServerMessageId(id) && outside(id))
    const newer = dropped((id) => keep.to !== undefined && compareInlineIds(id, keep.to) > 0)
    db.replaceResidentMessageWindow(
      chatId,
      kept.map((message) => message.id),
      db.fullChatWindows.isAtLatest(chatId) && !newer,
    )
    db.reconcileResidentMessageWindow(chatId)
    if (dropped((id) => keep.from !== undefined && compareInlineIds(id, keep.from) < 0)) entry.olderExhausted = false
    this.options.onChange(chatId)
  }

  /** The window's rows are the ones a page would join, not ones about to be replaced. */
  private async settled(chatId: ChatID) {
    let move = this.options.db.messageWindowMove(chatId)
    while (move) {
      await move
      move = this.options.db.messageWindowMove(chatId)
    }
  }

  private async loadOlder(chatId: ChatID) {
    const { db, pageSize } = this.options
    await this.settled(chatId)
    const messages = this.windowMessages(chatId)
    const oldest = messages.at(0)
    if (!oldest) return
    const oldestServer = messages.find((message) => isServerMessageId(message.messageId))
    if (!this.connected() || !oldestServer) {
      await this.local(chatId, "older", () =>
        db.hydrateMessageWindow(chatId, { limit: pageSize, before: messageWindowCursor(oldest) }),
      )
      return
    }
    const ranges = db.historyCoverage(chatId)
    // Rows shown below the window's certified run (a first frame or an
    // offline page) are not proven contiguous with it: page from the bottom
    // of the run, so the server re-proves them and the ranges join.
    const newestServer = messages
      .slice()
      .reverse()
      .find((message) => isServerMessageId(message.messageId))
    const run = newestServer ? certifiedRangeAt(ranges, BigInt(newestServer.messageId)) : undefined
    if (newestServer && run && BigInt(oldestServer.messageId) < run[0]) {
      await this.prove(chatId, "older", BigInt(newestServer.messageId), {
        mode: GetChatHistoryMode.HISTORY_MODE_OLDER,
        beforeId: makeMessageId(run[0]),
        limit: pageSize,
      })
      return
    }
    const lowest = BigInt(oldestServer.messageId)
    if (lowest <= 1n) return
    if (
      this.windows.get(chatId)?.olderExhausted &&
      isCertified(ranges, 1n, lowest - 1n)
    ) {
      return
    }
    const below = certifiedRangeAt(ranges, lowest - 1n)
    if (below) {
      // Certified right below the window: its stored rows are the history.
      const count = await this.local(chatId, "older", () =>
        db.hydrateMessageWindow(chatId, {
          limit: pageSize,
          before: messageWindowCursor(oldestServer),
          minMessageId: makeMessageId(below[0]),
        }),
      )
      if ((count ?? 0) > 0) return
      if (below[0] <= 1n) {
        this.markOlderExhausted(chatId)
        return
      }
      // The certified run holds no rows: page on from below it.
      await this.fetch(chatId, "older", {
        mode: GetChatHistoryMode.HISTORY_MODE_OLDER,
        beforeId: makeMessageId(below[0]),
        limit: pageSize,
      })
      return
    }
    await this.fetch(chatId, "older", {
      mode: GetChatHistoryMode.HISTORY_MODE_OLDER,
      beforeId: oldestServer.messageId,
      limit: pageSize,
    })
  }

  /**
   * The server page next to the certified run at `inRun`, over rows already
   * shown. It may prove those and bring nothing new, and a reader at that end
   * has nothing left to scroll to ask again: the load goes on, while each
   * page proves more, until there are messages to show or none are left.
   */
  private async prove(chatId: ChatID, edge: "older" | "newer", inRun: bigint, page: Omit<GetChatHistoryContext, "peerId">) {
    const bound = () => certifiedRangeAt(this.options.db.historyCoverage(chatId), inRun)?.[edge === "older" ? 0 : 1]
    const from = bound()
    const shown = this.edgeRow(chatId, edge)
    const done = this.begin(chatId, edge)
    try {
      if (!(await this.fetch(chatId, edge, page))) return
      if (this.edgeRow(chatId, edge) !== shown || bound() === from) return
      await (edge === "older" ? this.loadOlder(chatId) : this.loadNewer(chatId))
    } finally {
      done()
    }
  }

  /** Whether messages are missing somewhere after the window's first one. */
  private endsAtHole(chatId: ChatID, messages: readonly Message[]) {
    const ranges = this.options.db.historyCoverage(chatId)
    const oldest = messages.find((message) => isServerMessageId(message.messageId))
    return ranges.length > 0 && oldest != null && !isCertified(ranges, BigInt(oldest.messageId), HISTORY_TOP)
  }

  private async loadNewer(chatId: ChatID) {
    const { db, pageSize } = this.options
    await this.settled(chatId)
    const messages = this.windowMessages(chatId)
    // At latest, the messages missed while away are sync's to bring. Asked for while some are still missing, they come from the server.
    if (db.fullChatWindows.isAtLatest(chatId) && (!this.connected() || !this.endsAtHole(chatId, messages))) return
    const newest = messages.at(-1)
    if (!newest) return
    const newestServer = messages
      .slice()
      .reverse()
      .find((message) => isServerMessageId(message.messageId))
    if (!this.connected() || !newestServer) {
      await this.local(chatId, "newer", () =>
        db.hydrateMessageWindow(chatId, { limit: pageSize, after: messageWindowCursor(newest) }),
      )
      return
    }
    const ranges = db.historyCoverage(chatId)
    const oldestServer = messages.find((message) => isServerMessageId(message.messageId))
    const run = oldestServer ? certifiedRangeAt(ranges, BigInt(oldestServer.messageId)) : undefined
    if (oldestServer && run && run[1] < HISTORY_TOP && BigInt(newestServer.messageId) > run[1]) {
      await this.prove(chatId, "newer", BigInt(oldestServer.messageId), {
        mode: GetChatHistoryMode.HISTORY_MODE_NEWER,
        afterId: makeMessageId(run[1]),
        limit: pageSize,
      })
      return
    }
    const highest = BigInt(newestServer.messageId)
    const above = certifiedRangeAt(ranges, highest + 1n)
    if (above) {
      const count = await this.local(chatId, "newer", () =>
        db.hydrateMessageWindow(chatId, {
          limit: pageSize,
          after: messageWindowCursor(newestServer),
          ...(above[1] < HISTORY_TOP ? { maxMessageId: makeMessageId(above[1]) } : {}),
        }),
      )
      if ((count ?? 0) > 0 || above[1] >= HISTORY_TOP) return
      await this.fetch(chatId, "newer", {
        mode: GetChatHistoryMode.HISTORY_MODE_NEWER,
        afterId: makeMessageId(above[1]),
        limit: pageSize,
      })
      return
    }
    await this.fetch(chatId, "newer", {
      mode: GetChatHistoryMode.HISTORY_MODE_NEWER,
      afterId: newestServer.messageId,
      limit: pageSize,
    })
  }

  /**
   * A first page, from this device and then the server: one `initial` load
   * from start to the server request's start, so the window never looks
   * finished (and empty, or still refused) between the two.
   */
  private async load(chatId: ChatID, pages: () => Promise<void>) {
    const entry = this.windows.get(chatId)
    if (entry) {
      entry.failed = false
      entry.failedEdge = undefined
    }
    const done = this.begin(chatId, "initial")
    try {
      await pages()
    } finally {
      done()
    }
  }

  /**
   * While connected, show only the certified run that holds the chat's
   * newest message; the server page that follows extends it.
   */
  private latestBounds(chatId: ChatID): { minMessageId?: MessageID } {
    const { db } = this.options
    const lastMsgId = db.get(db.ref(DbObjectKind.Chat, chatId))?.lastMsgId
    const run =
      this.connected() && lastMsgId && isServerMessageId(lastMsgId)
        ? certifiedRangeAt(db.historyCoverage(chatId), BigInt(lastMsgId))
        : undefined
    return run ? { minMessageId: makeMessageId(run[0]) } : {}
  }

  private async loadLatest(chatId: ChatID, promote: boolean) {
    const { db, pageSize } = this.options
    await this.local(chatId, "initial", () =>
      promote
        ? db.promoteResidentMessageWindowToLatest(chatId, pageSize)
        : db.hydrateMessageWindow(chatId, { limit: pageSize, ...this.latestBounds(chatId) }).then(() => undefined),
    )
    // A thread the server is still making has nothing the device does not.
    if (db.get(db.ref(DbObjectKind.Chat, chatId))?.createState !== "pending") this.askLatest(chatId)
  }

  /** `opening`: the window has no reader yet, only rows other views put in memory. */
  private async loadAround(chatId: ChatID, messageId: MessageID, opening = false) {
    const { db, pageSize } = this.options
    const half = Math.floor(pageSize / 2)
    // While connected, only the certified run that holds the message. A
    // stored message in none (a pin, a quoted one) has unknown neighbors:
    // the rows stored next to it can be from days before or after, so it
    // counts as one only the server has.
    const connected = this.connected()
    const run = connected ? certifiedRangeAt(db.historyCoverage(chatId), BigInt(messageId)) : undefined
    if (connected && !run) db.beginResidentMessageWindowIntent(chatId)
    const found =
      (!connected || run !== undefined) &&
      (await this.local(chatId, "initial", () =>
        db.loadLocalWindowAroundMessage(chatId, {
          messageId,
          beforeLimit: half,
          afterLimit: half,
          ...(run ? { minMessageId: makeMessageId(run[0]), maxMessageId: makeMessageId(run[1]) } : {}),
        }),
      ))
    if (!found && (opening || this.windowMessages(chatId).length === 0)) {
      // Nothing local around the anchor: show the latest local window until
      // the server answers rather than an empty one.
      await this.local(chatId, "initial", () => db.hydrateMessageWindow(chatId, { limit: pageSize, ...this.latestBounds(chatId) }))
    }
    const page = {
      mode: GetChatHistoryMode.HISTORY_MODE_AROUND,
      anchorId: messageId,
      beforeLimit: half,
      afterLimit: half,
      includeAnchor: true,
    }
    if (found || this.windowMessages(chatId).length === 0) void this.refresh(chatId, page)
    else this.reach(chatId, messageId, page)
  }

  /**
   * Take a window that shows other rows to a message only the server has. It
   * keeps them and says it is loading until the answer: finished any sooner,
   * it would look as if the message were gone. With no answer, or no
   * connection for a while, it stays where it is, and the page no longer
   * moves it when it comes after all.
   */
  private reach(chatId: ChatID, messageId: MessageID, page: Omit<GetChatHistoryContext, "peerId">) {
    const { db, realtime, offline } = this.options
    const entry = this.windows.get(chatId)
    if (!entry) return
    const before = entry.reaching
    const done = this.begin(chatId, "initial")
    before?.end()
    let timer: ReturnType<typeof setTimeout> | undefined
    const watch = () => {
      clearTimeout(timer)
      if (realtime.connectionState !== "connected") timer = setTimeout(reaching.stay, offline() ? 0 : UNREACHABLE_AFTER_MS)
    }
    const unsubscribe = realtime.onConnectionState(watch)
    const reaching = {
      messageId,
      stay: () => {
        if (entry.reaching !== reaching) return
        const atLatest = db.fullChatWindows.isAtLatest(chatId)
        db.beginResidentMessageWindowIntent(chatId, atLatest)
        reaching.end()
        if (atLatest) this.proveLatest(chatId, entry)
      },
      end: () => {
        if (entry.reaching !== reaching) return
        entry.reaching = undefined
        clearTimeout(timer)
        unsubscribe()
        done()
      },
    }
    entry.reaching = reaching
    watch()
    void this.fetch(chatId, null, page).then((answered) => (answered ? reaching.end() : reaching.stay()))
  }

  /**
   * A window brought to latest from what this device stores (a send from an
   * unread line or from history) may hold rows that nothing proved run on to
   * the newest. Ask the server for the page that does, once, as this window's
   * latest move: a page still in flight to another place no longer applies.
   */
  private proveLatest(chatId: ChatID, entry: WindowEntry) {
    const { db } = this.options
    if (entry.latestPage !== undefined && entry.latestPage === db.captureResidentMessageWindowIntents().get(chatId)) return
    const ranges = db.historyCoverage(chatId)
    const oldest = this.windowMessages(chatId).find((message) => isServerMessageId(message.messageId))
    if (isCertified(ranges, oldest ? BigInt(oldest.messageId) : 1n, HISTORY_TOP)) return
    db.beginResidentMessageWindowIntent(chatId, true)
    this.askLatest(chatId)
  }

  /**
   * What was known of the messages is not any more: a window at latest asks
   * for its last ones again and what follows them, or it could not tell
   * whether the next message does. Rows further back stay in it.
   */
  proveAgain() {
    const { db, pageSize } = this.options
    for (const [chatId, entry] of this.windows) {
      if (entry.failed || !db.fullChatWindows.isAtLatest(chatId)) continue
      const shown = this.windowMessages(chatId).filter(({ messageId }) => isServerMessageId(messageId))
      const from = shown.at(-Math.ceil(pageSize / 2))
      if (shown.length <= pageSize || !from) this.proveLatest(chatId, entry)
      else void this.fetch(chatId, null, { mode: GetChatHistoryMode.HISTORY_MODE_NEWER, afterId: from.messageId, limit: pageSize })
    }
  }

  private askLatest(chatId: ChatID) {
    const { db, pageSize } = this.options
    const entry = this.windows.get(chatId)
    const intent = db.captureResidentMessageWindowIntents().get(chatId)
    if (entry) entry.latestPage = intent
    void this.refresh(chatId, { mode: GetChatHistoryMode.HISTORY_MODE_LATEST, limit: pageSize }).finally(() => {
      if (entry && entry.latestPage === intent) entry.latestPage = undefined
    })
  }

  /** Background server refresh. Shows a spinner only when the window is empty. */
  private refresh(chatId: ChatID, context: Omit<GetChatHistoryContext, "peerId">): Promise<boolean> {
    const empty = this.windowMessages(chatId).length === 0
    return this.fetch(chatId, empty ? "initial" : null, context)
  }

  private async local<T>(chatId: ChatID, loading: Exclude<Loading, "none">, load: () => Promise<T>) {
    const done = this.begin(chatId, loading)
    try {
      return await this.options.track(load())
    } catch (error) {
      this.options.logger.warn("window.local.failed", { error })
      return undefined
    } finally {
      done()
    }
  }

  private async fetch(
    chatId: ChatID,
    loading: Exclude<Loading, "none"> | null,
    context: Omit<GetChatHistoryContext, "peerId">,
  ): Promise<boolean> {
    const { db, realtime } = this.options
    const done = loading ? this.begin(chatId, loading) : () => this.options.onChange(chatId)
    const entry = this.windows.get(chatId)
    const whole = loading !== "older" && loading !== "newer"
    if (entry && whole) entry.reading += 1
    try {
      const result = await queryChatHistory(realtime, { ...context, peerId: inputPeerForChat(db, chatId) })
      if (
        context.mode === GetChatHistoryMode.HISTORY_MODE_OLDER &&
        result?.oneofKind === "getChatHistory" &&
        result.getChatHistory.messages.length === 0
      ) {
        // An empty older page certified everything below its boundary.
        this.markOlderExhausted(chatId)
      }
      if (entry) {
        entry.refused = false
        entry.purges = changeRevision(db)
      }
      // The account may see it after all, and nothing brought the chat itself.
      if (!db.get(db.ref(DbObjectKind.Chat, chatId))) this.options.readChat(chatId)
      return true
    } catch (error) {
      // Stopped or failed: the window keeps what it has. With nothing to keep it says so, or the chat would look empty.
      this.options.logger.debug("window.fetch.failed", { error })
      if (entry && loading === "initial") entry.failed = true
      if (entry && isRefused(error)) entry.refused = true
      if (entry && (loading === "older" || loading === "newer")) {
        entry.failedEdge = { edge: loading, at: this.edgeRow(chatId, loading) }
      }
      return false
    } finally {
      if (entry && whole) entry.reading -= 1
      done()
    }
  }

  private edgeRow(chatId: ChatID, edge: "older" | "newer"): MessageKey | undefined {
    return this.windowMessages(chatId).at(edge === "older" ? 0 : -1)?.id
  }

  private failedEdge(chatId: ChatID, entry: WindowEntry): "older" | "newer" | undefined {
    const failed = entry.failedEdge
    return failed && failed.at === this.edgeRow(chatId, failed.edge) ? failed.edge : undefined
  }

  private markOlderExhausted(chatId: ChatID) {
    const entry = this.windows.get(chatId)
    if (!entry || entry.olderExhausted) return
    entry.olderExhausted = true
    this.options.onChange(chatId)
  }

  private begin(chatId: ChatID, loading: Exclude<Loading, "none">) {
    const entry = this.windows.get(chatId)
    if (entry) {
      entry.loading.set(loading, (entry.loading.get(loading) ?? 0) + 1)
      if (entry.failedEdge?.edge === loading) entry.failedEdge = undefined
    }
    this.options.onChange(chatId)
    return () => {
      const count = entry?.loading.get(loading) ?? 0
      if (count <= 1) entry?.loading.delete(loading)
      else entry?.loading.set(loading, count - 1)
      this.options.onChange(chatId)
    }
  }

  private windowMessages(chatId: ChatID): Message[] {
    const { db } = this.options
    return db.fullChatWindows
      .keys(chatId)
      .flatMap((key) => {
        const message = db.get(db.ref(DbObjectKind.Message, key as MessageKey))
        return message ? [message] : []
      })
      .sort(compareMessagesByWindow)
  }

  private connected() {
    return this.options.realtime.connectionState === "connected"
  }
}
