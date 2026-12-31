/**
 * The `relatedThreads` query's server side: per subscription, the threads the
 * server named and where its next page starts. The threads started in a chat
 * (`GET_THREAD_SUBTHREADS`), or for a direct chat those the account shares
 * with the person (`GET_COMMON_CHATS`), as in the Mac's Chat Info
 * (`PeerInfoThreadsModel`).
 *
 * The device's own threads of the chat are listed at once
 * (`queries/compute.ts`); while connected the server's first page joins them,
 * and `ensure older` asks for the next. A page is listed when the last
 * messages of its threads are here too: a thread's time is that message's, and
 * the list goes by it.
 */
import type { QueryDescriptor, RelatedThreadsResource } from "@inline/core-protocol"
import type { ChatID } from "@inline/ids"
import type { Log } from "@inline/log"
import type { Db } from "../database"
import type { RealtimeClient } from "../realtime/realtime"
import { getRelatedThreads, type GetRelatedThreadsTransaction, type RelatedThreadsOffset } from "../realtime/transactions/get-related-threads"
import { peerUserForChat } from "./peers"

/** Threads per server page, as on the Mac. */
export const RELATED_THREADS_PAGE_SIZE = 30

type Entry = {
  chatId: ChatID
  /** Threads the server named, in its order. */
  listed: Set<ChatID>
  next: RelatedThreadsOffset | undefined
  /** The page under way. */
  asked: GetRelatedThreadsTransaction | undefined
  loading: boolean
  hasMore: boolean
  fetched: boolean
  failed: boolean
  /** False once closed, so a late page is dropped. */
  live: boolean
}

export type HostRelatedThreadsOptions = {
  db: Db
  realtime: RealtimeClient
  online: () => boolean
  /** Bring the last messages of these chats to the device. Never rejects. */
  lastMessages: (chatIds: readonly ChatID[]) => Promise<void>
  onChange: (handle: number) => void
  track: <T>(task: Promise<T>) => Promise<T>
  log: Log
}

export class HostRelatedThreads {
  private readonly entries = new Map<number, Entry>()

  constructor(private readonly options: HostRelatedThreadsOptions) {}

  open(handle: number, query: Extract<QueryDescriptor, { kind: "relatedThreads" }>) {
    this.close(handle)
    const entry: Entry = {
      chatId: query.chatId,
      listed: new Set(),
      next: undefined,
      asked: undefined,
      loading: false,
      hasMore: true,
      fetched: false,
      failed: false,
      live: true,
    }
    this.entries.set(handle, entry)
    if (this.options.online()) this.fetch(handle, entry)
  }

  close(handle: number) {
    const entry = this.entries.get(handle)
    if (!entry) return
    entry.live = false
    this.entries.delete(handle)
  }

  /** `ensure older`: the next page when there may be one, or the one that failed again. */
  older(handle: number) {
    const entry = this.entries.get(handle)
    if (!entry || entry.loading || !entry.hasMore || !this.options.online()) return
    this.fetch(handle, entry)
  }

  /** The connection came back: subscriptions that never got a page fetch their first. */
  setOnline(online: boolean) {
    if (!online) return
    for (const [handle, entry] of this.entries) {
      if (!entry.fetched && !entry.loading) this.fetch(handle, entry)
    }
  }

  stop() {
    for (const entry of this.entries.values()) entry.live = false
    this.entries.clear()
  }

  /** What the materializer needs for a subscription: `arriving` are threads new to the device whose page is not whole yet. */
  state(handle: number): { listed: ReadonlySet<ChatID>; arriving?: ReadonlySet<ChatID> | undefined; resource: RelatedThreadsResource } | undefined {
    const entry = this.entries.get(handle)
    if (!entry) return undefined
    const { loading, hasMore, fetched, failed } = entry
    return { listed: entry.listed, arriving: entry.asked?.added, resource: { kind: "relatedThreads", loading, hasMore, fetched, ...(failed ? { failed: true } : {}) } }
  }

  private fetch(handle: number, entry: Entry) {
    const settle = () => {
      entry.loading = false
      entry.asked = undefined
      this.options.onChange(handle)
    }
    entry.loading = true
    entry.failed = false
    this.options.onChange(handle)
    void this.options.track(
      this.page(entry).then(
        (page) => {
          if (!entry.live) return
          for (const id of page.chatIds) entry.listed.add(id)
          entry.next = page.next
          entry.hasMore = page.next !== undefined
          entry.fetched = true
          settle()
        },
        (error: unknown) => {
          if (!entry.live) return
          this.options.log.warn("relatedThreads.page.failed", { error })
          entry.failed = true
          settle()
        },
      ),
    )
  }

  private async page(entry: Entry) {
    const userId = peerUserForChat(this.options.db, entry.chatId)
    const transaction = getRelatedThreads({
      ...(userId ? { kind: "sharedWith" as const, userId } : { kind: "startedIn" as const, chatId: entry.chatId }),
      limit: RELATED_THREADS_PAGE_SIZE,
      ...(entry.next ? { offset: entry.next } : {}),
    })
    entry.asked = transaction
    await this.options.realtime.execute(transaction)
    const page = transaction.page ?? { chatIds: [], next: undefined }
    await this.options.lastMessages(page.chatIds)
    return page
  }
}
