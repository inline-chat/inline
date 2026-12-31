/**
 * Server search for UI contexts (`searchServerMessages`, `searchUsers`,
 * `searchAllMessages`), as request and answer like local search
 * (`search.ts`): subscribing runs it, the `remoteSearch` resource carries the
 * answer, and a replaced or released request never delivers. Its calls end
 * with it, so none is sent again on the next connection. Names of chats are
 * asked for any search: they end with the connection only.
 *
 * Read only: nothing is written to the replica. Message hits carry their
 * text and ranges (computed here with the local search's matcher, so they
 * highlight like local hits); people are plain `UserRow` values in the
 * resource. Offline, a request fails at once with `offline` (nothing is
 * queued: a search is worth nothing later). Quick Search's two also fail when
 * the connection ends before the answer.
 */
import {
  GlobalSearchExcerpt_Field,
  type GlobalMessageSearchHit,
  type Peer,
  type User as ProtocolUser,
} from "@inline-chat/protocol/core"
import type {
  QueryDescriptor,
  RemoteSearchResource,
  SearchMessageHit,
  ServerMessageHit,
  UserRow,
} from "@inline/core-protocol"
import {
  chatId as makeChatId,
  messageId as makeMessageId,
  spaceId as makeSpaceId,
  userId as makeUserId,
  type ChatID,
  type UserID,
} from "@inline/ids"
import type { Log } from "@inline/log"
import type { Db } from "../database"
import type { RealtimeClient } from "../realtime/realtime"
import { TransactionErrors, TransactionFailure, type Transaction } from "../realtime/transactions"
import { getChat } from "../realtime/transactions/get-chat"
import { searchMessages } from "../realtime/transactions/search-messages"
import { searchMessagesGlobal } from "../realtime/transactions/search-messages-global"
import { searchUsers } from "../realtime/transactions/search-users"
import { isSearchableQuery, matchRanges, parseQuery } from "../search"
import { displayName } from "../queries/membership"
import type { ReplicaView } from "../queries/view"
import { inputPeerForChat } from "./peers"
import { chatOfHit, senderOfHit, type HitChat } from "./search"

type RemoteQuery = Extract<QueryDescriptor, { kind: "searchServerMessages" | "searchUsers" | "searchAllMessages" }>

type Running = {
  live: boolean
  kind: RemoteQuery["kind"]
  resource: RemoteSearchResource
  /** What it asked the server and still waits for. */
  calls: Set<Transaction>
}

/** Hits an all-chats search looks for. The server may answer fewer, or none, and say that there is more. */
const ALL_MESSAGES_HITS = 20
/** An all-chats search ends after this, with what it found. */
const ALL_MESSAGES_LIMIT_MS = 30_000
/** Chats that are not on this device: how many names are asked for at a time, and how long a search waits for them. */
const CHAT_NAMES = 8
const CHAT_NAMES_WAIT_MS = 1_500

export type HostRemoteSearchOptions = {
  db: Db
  view: ReplicaView
  realtime: RealtimeClient
  userId: UserID
  online: () => boolean
  onChange: (handle: number) => void
  track: <T>(task: Promise<T>) => Promise<T>
  log: Log
}

/** A user found by the server, as a row value (not stored). */
export const searchUserRow = (user: ProtocolUser): UserRow => ({
  kind: "user",
  id: makeUserId(user.id),
  ...(user.firstName ? { firstName: user.firstName } : {}),
  ...(user.lastName ? { lastName: user.lastName } : {}),
  ...(user.username ? { username: user.username } : {}),
  ...(user.bot ? { bot: true } : {}),
  ...(user.profilePhoto?.cdnUrl ? { photoUrl: user.profilePhoto.cdnUrl } : {}),
  ...(user.profilePhoto?.transparent !== undefined ? { photoTransparent: user.profilePhoto.transparent } : {}),
})

export class HostRemoteSearch {
  private readonly running = new Map<number, Running>()
  /** What the server said of chats that are not on this device, for this session only. */
  private readonly namedChats = new Map<ChatID, HitChat>()
  private readonly naming = new Map<ChatID, { call: Transaction; done: Promise<void> }>()
  private readonly detach: () => void
  private stopped = false

  constructor(private readonly options: HostRemoteSearchOptions) {
    this.detach = options.realtime.onConnectionState((state) => {
      if (state === "connected") return
      for (const [handle, running] of this.running) {
        if (running.kind === "searchServerMessages" || running.resource.status !== "pending") continue
        running.live = false
        running.resource = { kind: "remoteSearch", status: "failed", reason: "offline" }
        options.onChange(handle)
        this.cancel(running.calls)
      }
      this.cancel(new Set([...this.naming.values()].map(({ call }) => call)))
    })
  }

  resource(handle: number): RemoteSearchResource | undefined {
    return this.running.get(handle)?.resource
  }

  open(handle: number, query: RemoteQuery) {
    this.close(handle)
    const running: Running = {
      live: true,
      kind: query.kind,
      resource: { kind: "remoteSearch", status: "pending" },
      calls: new Set(),
    }
    this.running.set(handle, running)
    const fail = (reason: "offline" | "invalid" | "server" | "unavailable") => {
      running.resource = { kind: "remoteSearch", status: "failed", reason }
      this.options.onChange(handle)
    }
    if (this.stopped) return fail("unavailable")
    if (query.kind !== "searchUsers" && !isSearchableQuery(query.request.query)) return fail("invalid")
    if (!this.options.online()) return fail("offline")
    void this.options.track(
      this.run(query, running).then(
        (resource) => {
          if (!running.live) return
          running.resource = resource
          this.options.onChange(handle)
        },
        (error: unknown) => {
          if (!running.live) return
          const kind = error instanceof TransactionFailure ? error.kind : undefined
          // Quick Search does without the server's messages: a server that refuses them is no fault here.
          const expected = query.kind === "searchAllMessages" && (kind === "rpc-error" || kind === "timeout")
          this.options.log[expected ? "debug" : "warn"]("remoteSearch.failed", { error })
          fail(kind === "not-connected" ? "offline" : kind === "stopped" ? "unavailable" : "server")
        },
      ),
    )
  }

  close(handle: number) {
    const running = this.running.get(handle)
    if (!running) return
    running.live = false
    this.running.delete(handle)
    this.cancel(running.calls)
  }

  stop() {
    this.stopped = true
    this.detach()
    for (const running of this.running.values()) running.live = false
    this.running.clear()
    this.namedChats.clear()
  }

  private cancel(calls: ReadonlySet<Transaction>) {
    if (calls.size > 0) this.options.realtime.cancelTransactions((transaction) => calls.has(transaction))
  }

  /** Ask the server on behalf of a search: the call ends when the search does. */
  private async ask(running: Running, transaction: Transaction) {
    running.calls.add(transaction)
    try {
      await this.options.realtime.execute(transaction)
    } finally {
      running.calls.delete(transaction)
    }
  }

  private async run(query: RemoteQuery, running: Running): Promise<RemoteSearchResource> {
    const { db } = this.options
    if (query.kind === "searchAllMessages") {
      const found = await this.allMessages(query.request.query.trim(), running)
      return { kind: "remoteSearch", status: "done", result: { kind: "allMessages", hits: await this.hits(found, running) } }
    }
    if (query.kind === "searchUsers") {
      const transaction = searchUsers({
        query: query.request.query.trim(),
        ...(query.request.limit ? { limit: query.request.limit } : {}),
      })
      await this.ask(running, transaction)
      const users = (transaction.result?.users ?? [])
        .filter((user) => user.id > 0n && String(user.id) !== this.options.userId)
        .map(searchUserRow)
      return { kind: "remoteSearch", status: "done", result: { kind: "users", users } }
    }
    const request = query.request
    const chatId = request.chatId as ChatID
    const limit = request.limit ?? 50
    const transaction = searchMessages({
      chatId,
      peerId: inputPeerForChat(db, chatId),
      queries: [request.query.trim()],
      limit,
      ...(request.offsetId ? { offsetId: BigInt(request.offsetId) } : {}),
      ...(request.countOnly ? { countOnly: true } : {}),
    })
    await this.ask(running, transaction)
    const answer = transaction.result
    if (request.countOnly) {
      return {
        kind: "remoteSearch",
        status: "done",
        result: { kind: "count", chatId, count: Math.max(0, answer?.totalCount ?? 0) },
      }
    }
    const parsed = parseQuery(request.query)
    const messages = (answer?.messages ?? [])
      .filter((message) => String(message.chatId) === chatId && message.id > 0n)
      .sort((left, right) => (left.id > right.id ? -1 : left.id < right.id ? 1 : 0))
    const hits: ServerMessageHit[] = messages.map((message) => {
      const text = message.message ?? ""
      return {
        messageId: makeMessageId(message.id),
        fromId: makeUserId(message.fromId),
        date: Number(message.date),
        out: message.out === true,
        text,
        ranges: (parsed ? (matchRanges(text, parsed) ?? []) : []).map((range) => [range[0], range[1]] as const),
      }
    })
    const last = messages.at(-1)
    return {
      kind: "remoteSearch",
      status: "done",
      result: {
        kind: "messages",
        chatId,
        hits,
        ...(messages.length >= limit && last ? { nextOffsetId: makeMessageId(last.id) } : {}),
      },
    }
  }

  /** The newest hits. A page may be empty with more to come. */
  private async allMessages(query: string, running: Running): Promise<GlobalMessageSearchHit[]> {
    const found: GlobalMessageSearchHit[] = []
    let late = false
    const limit = setTimeout(() => {
      late = true
      this.cancel(running.calls)
    }, ALL_MESSAGES_LIMIT_MS)
    try {
      let cursor: string | undefined
      do {
        const page = searchMessagesGlobal({ query, limit: ALL_MESSAGES_HITS, ...(cursor ? { cursor } : {}) })
        await this.ask(running, page)
        found.push(...(page.result?.hits ?? []))
        cursor = page.result?.nextCursor
      } while (cursor && found.length < ALL_MESSAGES_HITS && running.live && !late)
    } catch (error) {
      // What came before is an answer.
      if (found.length === 0) throw late ? new TransactionFailure(TransactionErrors.timeout()) : error
    } finally {
      clearTimeout(limit)
    }
    return found
  }

  private async hits(found: readonly GlobalMessageSearchHit[], running: Running): Promise<SearchMessageHit[]> {
    const { view, userId } = this.options
    const chats = new Map(found.map((hit) => [makeChatId(hit.chatId), hit.peer]))
    await this.nameChats(chats, running)
    return found.map((hit): SearchMessageHit => {
      const chatId = makeChatId(hit.chatId)
      const person = personOf(hit.peer)
      const chat = chatOfHit(view, chatId, person) ?? this.namedChats.get(chatId)
      const fromId = makeUserId(hit.fromUserId)
      const senderName = senderOfHit(view, userId, person ? { chatTitle: "", peerUserId: person } : chat, fromId)
      const { text: snippet = "", highlights = [] } =
        hit.excerpts.find((excerpt) => excerpt.field === GlobalSearchExcerpt_Field.BODY) ?? hit.excerpts[0] ?? {}
      const ranges = highlights
        .filter(({ offset, length }) => length > 0 && offset + length <= snippet.length)
        .map(({ offset, length }) => [offset, offset + length] as const)
      return {
        chatId,
        messageId: makeMessageId(hit.messageId),
        ...(chat ?? { chatTitle: "Chat", ...(person ? { peerUserId: person } : {}) }),
        fromId,
        ...(senderName ? { senderName } : {}),
        date: Number(hit.date),
        snippet,
        ...(ranges.length > 0 ? { snippetRanges: ranges } : {}),
      }
    })
  }

  /** Ask for the names of the chats that are not on this device. One that takes too long, or longer than its search, is there for the next. */
  private async nameChats(chats: ReadonlyMap<ChatID, Peer | undefined>, running: Running) {
    if (!running.live) return
    const unknown = [...chats].filter(
      ([chatId, peer]) => !this.namedChats.has(chatId) && !chatOfHit(this.options.view, chatId, personOf(peer)),
    )
    if (unknown.length === 0) return
    const names = unknown.flatMap(
      ([chatId, peer]) => this.naming.get(chatId) ?? (this.naming.size < CHAT_NAMES ? this.nameChat(chatId, peer) : []),
    )
    let timer: ReturnType<typeof setTimeout> | undefined
    const enough = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, CHAT_NAMES_WAIT_MS)
    })
    await Promise.race([Promise.all(names.map(({ done }) => done)), enough])
    clearTimeout(timer)
  }

  private nameChat(chatId: ChatID, peer: Peer | undefined) {
    const person = personOf(peer)
    const call = getChat({
      peerId: {
        type: person
          ? { oneofKind: "user", user: { userId: BigInt(person) } }
          : { oneofKind: "chat", chat: { chatId: BigInt(chatId) } },
      },
      readOnly: true,
    })
    const done = this.options.realtime
      .query(call)
      .then(
        () => {
          const { chat, user } = call.result ?? {}
          if (!chat || this.stopped) return
          this.namedChats.set(chatId, {
            chatTitle: user ? displayName(user) : chat.title.trim() || "Untitled",
            ...(user ? { peerUserId: makeUserId(user.id) } : {}),
            ...(chat.spaceId ? { spaceId: makeSpaceId(chat.spaceId) } : {}),
          })
        },
        (error: unknown) => this.options.log.debug("remoteSearch.chatName.failed", { error }),
      )
      .finally(() => this.naming.delete(chatId))
    const naming = { call, done }
    this.naming.set(chatId, naming)
    return naming
  }
}

/** The other person of a direct chat. */
const personOf = (peer: Peer | undefined): UserID | undefined =>
  peer?.type.oneofKind === "user" ? makeUserId(peer.type.user.userId) : undefined
