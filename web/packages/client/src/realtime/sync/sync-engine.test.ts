import {
  GetUpdatesResult_ResultType,
  Method,
  SyncSkippedSequence_Reason,
  Update,
  type RpcCall,
  type RpcResult,
} from "@inline-chat/protocol/core"
import { chatId, messageId, userId } from "@inline/ids"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { Db } from "../../database"
import {
  DbObjectKind,
  messageKey,
  type Message,
} from "../../database/models"
import type { InlinePersistenceCollection } from "../../database/persistence"
import { DbQueryPlanType } from "../../database/types"
import { forgetLiveMessageChanges } from "../updates"
import { MemorySyncStorage, type SyncStorage } from "./sync-storage"
import { DbSyncStorage } from "./db-sync-storage"
import { SyncEngine, type SyncBucketStall, type SyncEngineOptions, type SyncRpcClient } from "./sync-engine"
import type { SyncBucketKey } from "./sync-types"

const chatPeer = {
  type: {
    oneofKind: "chat" as const,
    chat: { chatId: 10n },
  },
}

const chatKey: SyncBucketKey = {
  kind: "chat",
  peer: chatPeer,
}

const messageUpdate = (seq: number, messageId: number) =>
  Update.create({
    seq,
    date: BigInt(1_000 + seq),
    update: {
      oneofKind: "newMessage",
      newMessage: {
        message: {
          id: BigInt(messageId),
          chatId: 10n,
          peerId: chatPeer,
          fromId: 7n,
          out: false,
          date: BigInt(1_000 + seq),
          message: `message ${messageId}`,
        },
      },
    },
  })

const hint = (seq: number) =>
  Update.create({
    update: {
      oneofKind: "chatHasNewUpdates",
      chatHasNewUpdates: {
        chatId: 10n,
        peerId: chatPeer,
        updateSeq: seq,
      },
    },
  })

class FakeSyncClient implements SyncRpcClient {
  readonly calls: Array<{ method: Method; input: RpcCall["input"] }> = []
  chatUpdates: (
    input: Extract<RpcCall["input"], { oneofKind: "getUpdates" }>,
  ) => RpcResult["result"] | Promise<RpcResult["result"]> = () => ({
    oneofKind: "getUpdates",
    getUpdates: {
      updates: [],
      seq: 0n,
      date: 0n,
      final: true,
      resultType: GetUpdatesResult_ResultType.EMPTY,
      skippedSequences: [],
    },
  })
  userUpdates: (
    input: Extract<RpcCall["input"], { oneofKind: "getUpdates" }>,
  ) => RpcResult["result"] | Promise<RpcResult["result"]> = (input) => ({
    oneofKind: "getUpdates",
    getUpdates: {
      updates: [],
      seq: input.getUpdates.startSeq,
      date: 0n,
      final: true,
      resultType: GetUpdatesResult_ResultType.EMPTY,
      skippedSequences: [],
    },
  })
  chatSnapshot?: RpcResult["result"]
  chatHistory?: RpcResult["result"]
  /** Answers to successive discoveries; then "nothing found". */
  discoveries: boolean[] = []

  async callRpc(method: Method, input: RpcCall["input"]) {
    this.calls.push({ method, input })

    if (method === Method.GET_UPDATES_STATE) {
      return {
        oneofKind: "getUpdatesState" as const,
        getUpdatesState: {
          date: 2_000n,
          updatesFound: this.discoveries.shift() ?? false,
        },
      }
    }
    if (method === Method.GET_CHAT) {
      if (!this.chatSnapshot) throw new Error("missing chat snapshot")
      return this.chatSnapshot
    }
    if (method === Method.GET_CHAT_HISTORY) {
      if (!this.chatHistory) throw new Error("missing chat history")
      return this.chatHistory
    }
    if (method !== Method.GET_UPDATES || input.oneofKind !== "getUpdates") {
      throw new Error(`unexpected method ${method}`)
    }

    if (input.getUpdates.bucket?.type.oneofKind === "user") {
      return this.userUpdates(input)
    }
    return this.chatUpdates(input)
  }
}

const createEngine = (
  db = new Db({ autoHydrate: false }),
  storage: SyncStorage = new MemorySyncStorage(),
  client = new FakeSyncClient(),
  extra: Partial<SyncEngineOptions> = {},
) => ({
  db,
  storage,
  client,
  engine: new SyncEngine({
    db,
    storage,
    client,
    now: () => 10_000,
    retryDelaysMs: [60_000],
    ...extra,
  }),
})

/** "Something is new in chat 10, through `seq`." */
const chatHint = (seq: number) =>
  Update.create({ update: { oneofKind: "chatHasNewUpdates", chatHasNewUpdates: { chatId: 10n, peerId: chatKey.peer, updateSeq: seq } } })

describe("SyncEngine", () => {
  it("fetches a user hint without advancing its cursor before the replay commits", async () => {
    const context = createEngine()
    await context.engine.connectionOpened()
    await context.engine.idle()
    let resolveResponse!: (value: RpcResult["result"]) => void
    const response = {
      promise: new Promise<RpcResult["result"]>((resolve) => { resolveResponse = resolve }),
      resolve: (value: RpcResult["result"]) => resolveResponse(value),
    }
    let resolveRequested!: () => void
    const requested = {
      promise: new Promise<void>((resolve) => { resolveRequested = resolve }),
      resolve: () => resolveRequested(),
    }
    const calls: Array<Extract<RpcCall["input"], { oneofKind: "getUpdates" }>> = []
    context.client.userUpdates = (input) => {
      calls.push(input)
      requested.resolve()
      return response.promise
    }
    const userHint = Update.create({ update: {
      oneofKind: "userHasNewUpdates", userHasNewUpdates: { updateSeq: 1 },
    } })
    try {
      await context.engine.processPush([userHint, userHint])
      await requested.promise
      expect(calls).toHaveLength(1)
      expect(calls[0]?.getUpdates).toMatchObject({ startSeq: 0n, seqEnd: 0n })
      expect(await context.storage.getBucketState({ kind: "user" })).toEqual({ seq: 0, date: 0 })
      response.resolve({ oneofKind: "getUpdates", getUpdates: {
        updates: [Update.create({ seq: 1, date: 1001n, update: {
          oneofKind: "updatedUser", updatedUser: { user: { id: 7n, firstName: "Recovered" } },
        } })],
        seq: 1n, date: 1001n, final: true,
        resultType: GetUpdatesResult_ResultType.SLICE, skippedSequences: [],
      } })
      await context.engine.idle()
      expect(await context.storage.getBucketState({ kind: "user" })).toEqual({ seq: 1, date: 1001 })
      expect(context.db.queryCollection(DbQueryPlanType.Objects, DbObjectKind.User)[0]?.firstName).toBe("Recovered")
      await context.engine.processPush([userHint])
      await context.engine.idle()
      expect(calls).toHaveLength(1)
    } finally {
      response.resolve({ oneofKind: "getUpdates", getUpdates: {
        updates: [], seq: 0n, date: 0n, final: true,
        resultType: GetUpdatesResult_ResultType.SLICE, skippedSequences: [],
      } })
      await context.engine.stop()
    }
  })

  it("ignores invalid user-hint targets without starting a replay", async () => {
    const context = createEngine()
    await context.engine.connectionOpened()
    await context.engine.idle()
    const before = context.client.calls.length
    await context.engine.processPush([0, -1, NaN, Number.MAX_SAFE_INTEGER + 1].map((updateSeq) =>
      Update.create({ update: { oneofKind: "userHasNewUpdates", userHasNewUpdates: { updateSeq } } }),
    ))
    await context.engine.idle()
    expect(context.client.calls).toHaveLength(before)
    await context.engine.stop()
  })

  it("reads a stretch of a chat too long to replay in one go in slices, to its end", async () => {
    const context = createEngine()
    await context.storage.setBucketState(chatKey, { seq: 100, date: 1_000 })
    context.client.chatUpdates = ({ getUpdates: { startSeq, seqEnd } }) => {
      const tooLong = seqEnd === 0n && startSeq === 100n
      const end = tooLong || seqEnd === 0n ? 1_600n : seqEnd
      return {
        oneofKind: "getUpdates",
        getUpdates: {
          updates: [],
          seq: end,
          date: 1_500n,
          final: !tooLong,
          resultType: tooLong ? GetUpdatesResult_ResultType.TOO_LONG : GetUpdatesResult_ResultType.EMPTY,
          skippedSequences: tooLong
            ? []
            : Array.from({ length: Number(end - startSeq) }, (_, index) => ({
                seq: startSeq + BigInt(index + 1),
                reason: SyncSkippedSequence_Reason.IRRELEVANT_TO_BUCKET,
              })),
        },
      }
    }

    await context.engine.connectionOpened()
    await context.engine.processPush([chatHint(1_600)])
    await context.engine.idle()

    const requests = context.client.calls.flatMap(({ method, input }) =>
      method === Method.GET_UPDATES &&
        input.oneofKind === "getUpdates" &&
        input.getUpdates.bucket?.type.oneofKind === "chat"
        ? [input.getUpdates]
        : [],
    )
    expect(requests.map(({ startSeq, seqEnd, totalLimit }) => [startSeq, seqEnd, totalLimit])).toEqual([
      [100n, 0n, 1_000],
      [100n, 1_100n, 1_000],
      [1_100n, 0n, 1_000],
    ])
    expect(await context.storage.getBucketState(chatKey)).toEqual({ seq: 1_600, date: 1_500 })
    await context.engine.stop()
  })

  it("backs off instead of busy-looping when a server repeats a TOO_LONG boundary", async () => {
    const context = createEngine()
    await context.storage.setBucketState(chatKey, { seq: 100, date: 1_000 })
    context.client.chatUpdates = () => ({
      oneofKind: "getUpdates",
      getUpdates: {
        updates: [],
        seq: 500n,
        date: 1_500n,
        final: false,
        resultType: GetUpdatesResult_ResultType.TOO_LONG,
        skippedSequences: [],
      },
    })

    await context.engine.connectionOpened()
    await context.engine.processPush([chatHint(500)])
    await context.engine.idle()

    const fetchCount = () =>
      context.client.calls.filter(
        ({ method, input }) =>
          method === Method.GET_UPDATES &&
          input.oneofKind === "getUpdates" &&
          input.getUpdates.bucket?.type.oneofKind === "chat",
      ).length
    expect(fetchCount()).toBe(2)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(fetchCount()).toBe(2)
    await context.engine.stop()
  })

  it("fills a realtime sequence gap before applying the newest message", async () => {
    const context = createEngine()
    const first = messageUpdate(1, 101)
    const second = messageUpdate(2, 102)
    context.client.chatUpdates = () => ({
      oneofKind: "getUpdates",
      getUpdates: {
        updates: [first, second],
        seq: 2n,
        date: 1_002n,
        final: true,
        resultType: GetUpdatesResult_ResultType.SLICE,
        skippedSequences: [],
      },
    })

    await context.engine.connectionOpened()
    await context.engine.processPush([second])
    await context.engine.idle()

    expect(
      context.db.get(
        context.db.ref(
          DbObjectKind.Message,
          messageKey(chatId(10), messageId(101)),
        ),
      )?.message,
    ).toBe("message 101")
    expect(
      context.db.get(
        context.db.ref(
          DbObjectKind.Message,
          messageKey(chatId(10), messageId(102)),
        ),
      )?.message,
    ).toBe("message 102")
    expect(await context.storage.getBucketState(chatKey)).toMatchObject({
      seq: 2,
    })
    await context.engine.stop()
  })

  it("applies the next contiguous realtime update without a catch-up RPC", async () => {
    const context = createEngine()
    await context.storage.setBucketState(chatKey, {
      seq: 1,
      date: 1_001,
    })

    await context.engine.connectionOpened()
    await context.engine.processPush([messageUpdate(2, 102)])
    await context.engine.idle()

    const chatFetches = context.client.calls.filter(
      ({ method, input }) =>
        method === Method.GET_UPDATES &&
        input.oneofKind === "getUpdates" &&
        input.getUpdates.bucket?.type.oneofKind === "chat",
    )
    expect(chatFetches).toHaveLength(0)
    expect(await context.storage.getBucketState(chatKey)).toMatchObject({
      seq: 2,
    })
    await context.engine.stop()
  })

  it("takes the answer to a call into its chat's order, so the next push is no gap", async () => {
    const context = createEngine()
    await context.storage.setBucketState(chatKey, { seq: 1, date: 1_001 })
    await context.engine.connectionOpened()

    const receipt = Update.create({ update: { oneofKind: "updateMessageId", updateMessageId: { messageId: 102n, randomId: 5n } } })
    await context.engine.processAnswer({ oneofKind: "sendMessage", sendMessage: { updates: [receipt, messageUpdate(2, 102)], addedUserIds: [], unaddedUserIds: [] } })
    await context.engine.processAnswer({ oneofKind: "reserveChatIds", reserveChatIds: { reservations: [] } })
    await context.engine.processPush([messageUpdate(3, 103)])
    await context.engine.idle()

    const chatFetches = context.client.calls.filter(
      ({ input }) => input.oneofKind === "getUpdates" && input.getUpdates.bucket?.type.oneofKind === "chat",
    )
    expect(chatFetches).toHaveLength(0)
    expect(await context.storage.getBucketState(chatKey)).toMatchObject({ seq: 3 })
    await context.engine.stop()
  })

  it("fetches after a reconnect what was pushed before it and still waited: that copy lacks what came since", async () => {
    const context = createEngine()
    const reaction = (emoji: string) => ({ emoji, userId: 7n, messageId: 102n, chatId: 10n, date: 1_004n })
    const edit = (...emoji: string[]) =>
      Update.create({
        seq: 4,
        date: 1_004n,
        update: {
          oneofKind: "editMessage",
          editMessage: {
            message: { id: 102n, chatId: 10n, fromId: 7n, out: false, date: 1_002n, message: "edited", reactions: { reactions: emoji.map(reaction) } },
          },
        },
      })
    await context.storage.setBucketState(chatKey, { seq: 1, date: 1_001 })
    await context.engine.connectionOpened()
    await context.engine.processPush([messageUpdate(2, 102)])
    await context.engine.idle()

    // The edit comes ahead of change 3, and waits for the read of it. A reaction is pushed, and the connection drops.
    let drop = (_error: Error) => {}
    context.client.chatUpdates = () => new Promise((_resolve, reject) => void (drop = reject))
    await context.engine.processPush([edit("👀")])
    await vi.waitFor(() => expect(context.client.calls.at(-1)?.input.oneofKind).toBe("getUpdates"))
    await context.engine.processPush([messageUpdate(3, 103)])
    await context.engine.processPush([
      Update.create({ update: { oneofKind: "updateReaction", updateReaction: { reaction: reaction("🎉") } } }),
    ])
    context.engine.connectionInterrupted()
    drop(new Error("disconnected"))
    await context.engine.idle()

    context.client.chatUpdates = () => ({
      oneofKind: "getUpdates",
      getUpdates: {
        updates: [messageUpdate(3, 103), edit("👀", "🎉")],
        seq: 4n,
        date: 1_004n,
        final: true,
        resultType: GetUpdatesResult_ResultType.SLICE,
        skippedSequences: [],
      },
    })
    forgetLiveMessageChanges(context.db)
    await context.engine.connectionOpened()
    await context.engine.idle()
    const message = context.db.get(context.db.ref(DbObjectKind.Message, messageKey(chatId(10), messageId(102))))
    expect(message?.message).toBe("edited")
    expect(message?.reactions?.reactions.map(({ emoji }) => emoji)).toEqual(["👀", "🎉"])
    expect(await context.storage.getBucketState(chatKey)).toMatchObject({ seq: 4 })
    await context.engine.stop()
  })

  it("reads all that is new after a reconnect, not just up to a change it had heard of", async () => {
    const context = createEngine()
    const user: SyncBucketKey = { kind: "user" }
    await context.storage.setBucketState(user, { seq: 1, date: 1_001 })
    await context.engine.connectionOpened()
    await context.engine.idle()

    // Change 4 is pushed before 2 and 3 are here, and the connection drops while they are read.
    const answer = context.client.userUpdates
    const ends: bigint[] = []
    let drop = (_error: Error) => {}
    context.client.userUpdates = (input) => {
      ends.push(input.getUpdates.seqEnd)
      return new Promise((_resolve, reject) => void (drop = reject))
    }
    await context.engine.processPush([
      Update.create({ seq: 4, date: 1_004n, update: { oneofKind: "updateReadMaxId", updateReadMaxId: { peerId: chatPeer, readMaxId: 9n, unreadCount: 0 } } }),
    ])
    await vi.waitFor(() => expect(ends).toEqual([0n]))
    context.engine.connectionInterrupted()
    drop(new Error("disconnected"))
    await context.engine.idle()

    context.client.userUpdates = (input) => {
      ends.push(input.getUpdates.seqEnd)
      return answer(input)
    }
    await context.engine.connectionOpened()
    await context.engine.idle()
    expect(ends[1]).toBe(0n)
    await context.engine.stop()
  })

  it("holds the global sync date while a discovery round that found updates converges", async () => {
    const client = new FakeSyncClient()
    // The first discovery finds updates; the confirmation after work goes idle finds none.
    client.discoveries = [true]
    const context = createEngine(undefined, undefined, client, { discoveryConfirmDelayMs: 10 })
    await context.storage.setState({ lastSyncDate: 500 })
    await context.storage.setBucketState(chatKey, { seq: 1, date: 1_001 })

    await context.engine.connectionOpened()
    await context.engine.idle()
    // One bucket commits a recent date; another found bucket may not have synced yet.
    await context.engine.processPush([messageUpdate(2, 102)])
    expect((await context.storage.getState()).lastSyncDate).toBe(500)

    // Once work is idle, a discovery that finds nothing closes the round and moves the date.
    await new Promise((resolve) => setTimeout(resolve, 50))
    await context.engine.idle()
    expect(
      context.client.calls.filter(({ method }) => method === Method.GET_UPDATES_STATE),
    ).toHaveLength(2)
    expect((await context.storage.getState()).lastSyncDate).toBe(2_000 - 15)
    await context.engine.stop()
  })

  it("is catching up from a connection opening until what changed is applied, once per connection", async () => {
    const seen: boolean[] = []
    const context = createEngine(undefined, undefined, undefined, { onCatchUpChanged: () => seen.push(context.engine.catchingUp) })
    expect(context.engine.catchingUp).toBe(false)
    await context.engine.connectionOpened()
    expect(context.engine.catchingUp).toBe(true)
    await context.engine.idle()
    expect(context.engine.catchingUp).toBe(false)
    // Live updates are not catching up.
    await context.storage.setBucketState(chatKey, { seq: 1, date: 1_001 })
    await context.engine.processPush([messageUpdate(2, 102)])
    expect(seen).toEqual([true, false])
    // Losing the connection ends it without a report: the connection's own state changes then.
    void context.engine.connectionOpened()
    context.engine.connectionInterrupted()
    expect(context.engine.catchingUp).toBe(false)
    expect(seen).toEqual([true, false, true])
    await context.engine.stop()
  })

  it("asks again what changed when the server refused every try, and is still catching up meanwhile", async () => {
    vi.useFakeTimers()
    try {
      const client = new FakeSyncClient()
      const asked = client.callRpc.bind(client)
      let refuse = true
      client.callRpc = (async (method: Method, input: RpcCall["input"]) => {
        if (refuse && method === Method.GET_UPDATES_STATE) throw new Error("unavailable")
        return asked(method, input)
      }) as typeof client.callRpc
      const context = createEngine(undefined, undefined, client, { discoveryRetryDelayMs: 30_000 })
      await context.engine.connectionOpened()
      await vi.advanceTimersByTimeAsync(9_000)
      expect(context.engine.catchingUp).toBe(true)
      refuse = false
      await vi.advanceTimersByTimeAsync(30_000)
      expect(client.calls.filter(({ method }) => method === Method.GET_UPDATES_STATE)).toHaveLength(1)
      expect(context.engine.catchingUp).toBe(false)
      await context.engine.stop()
    } finally {
      vi.useRealTimers()
    }
  })

  describe("catching up always asks, and always ends", () => {
    beforeEach(() => void vi.useFakeTimers())
    afterEach(() => void vi.useRealTimers())

    const asked = (client: FakeSyncClient) => client.calls.filter(({ method }) => method === Method.GET_UPDATES_STATE).length
    const chatFetches = (client: FakeSyncClient) =>
      client.calls.filter(
        ({ input }) => input.oneofKind === "getUpdates" && input.getUpdates.bucket?.type.oneofKind === "chat",
      ).length

    it("retries a discovery whose starting date could not be stored", async () => {
      const storage = new MemorySyncStorage()
      const setState = storage.setState.bind(storage)
      let refuse = true
      storage.setState = async (state) => (refuse ? false : setState(state))
      const { engine, client } = createEngine(undefined, storage)
      await engine.connectionOpened()
      await vi.advanceTimersByTimeAsync(500)
      expect(asked(client)).toBe(0)
      expect(engine.catchingUp).toBe(true)
      refuse = false
      await vi.advanceTimersByTimeAsync(1_000)
      expect(asked(client)).toBe(1)
      expect(engine.catchingUp).toBe(false)
      await engine.stop()
    })

    it("a discovery the server keeps refusing stalls, and a retry starts it again", async () => {
      const client = new FakeSyncClient()
      const answer = client.callRpc.bind(client)
      let refuse = true
      let refused = 0
      client.callRpc = (async (method: Method, input: RpcCall["input"]) => {
        if (refuse && method === Method.GET_UPDATES_STATE) {
          refused += 1
          throw new Error("refused")
        }
        return answer(method, input)
      }) as typeof client.callRpc
      const stalls: SyncBucketStall[] = []
      const { engine } = createEngine(undefined, undefined, client, { onBucketStalled: (stall) => stalls.push(stall) })
      await engine.connectionOpened()
      await vi.advanceTimersByTimeAsync(10 * 60_000)
      expect(engine.catchingUp).toBe(false)
      expect(refused).toBe(8)
      expect(stalls).toMatchObject([{ key: { kind: "user" }, reason: "retry-limit", attempts: 8 }])
      expect(engine.stalledBuckets()).toMatchObject([{ key: { kind: "user" }, reason: "retry-limit" }])

      refuse = false
      engine.retryStalledBuckets()
      expect(engine.stalledBuckets()).toEqual([])
      expect(engine.catchingUp).toBe(true)
      await vi.advanceTimersByTimeAsync(0)
      expect(asked(client)).toBe(1)
      expect(engine.catchingUp).toBe(false)
      await engine.stop()
    })

    it("waits for the chats a discovery found, whose hints follow its answer", async () => {
      const { engine, client } = createEngine()
      client.discoveries = [true]
      client.chatUpdates = () => ({
        oneofKind: "getUpdates",
        getUpdates: {
          updates: [messageUpdate(1, 101)],
          seq: 1n,
          date: 1_001n,
          final: true,
          resultType: GetUpdatesResult_ResultType.SLICE,
          skippedSequences: [],
        },
      })
      await engine.connectionOpened()
      await vi.advanceTimersByTimeAsync(500)
      expect(engine.catchingUp).toBe(true)
      await engine.processPush([hint(1)])
      await vi.advanceTimersByTimeAsync(2_500)
      expect(chatFetches(client)).toBe(1)
      expect(asked(client)).toBe(2)
      expect(engine.catchingUp).toBe(false)
      await engine.stop()
    })

    it("ends as soon as what was found is here, when the hints come ahead of the answer as the server sends them", async () => {
      const client = new FakeSyncClient()
      const { engine } = createEngine(undefined, undefined, client)
      const answer = client.callRpc.bind(client)
      client.callRpc = (async (method: Method, input: RpcCall["input"]) => {
        if (method === Method.GET_UPDATES_STATE) void engine.processPush([hint(1)])
        // A fetch takes a moment.
        else await new Promise((resolve) => setTimeout(resolve, 100))
        return answer(method, input)
      }) as typeof client.callRpc
      client.discoveries = [true]
      client.chatUpdates = () => ({
        oneofKind: "getUpdates",
        getUpdates: {
          updates: [messageUpdate(1, 101)],
          seq: 1n,
          date: 1_001n,
          final: true,
          resultType: GetUpdatesResult_ResultType.SLICE,
          skippedSequences: [],
        },
      })
      await engine.connectionOpened()
      await vi.advanceTimersByTimeAsync(50)
      expect(engine.catchingUp).toBe(true)
      await vi.advanceTimersByTimeAsync(100)
      expect(chatFetches(client)).toBe(1)
      expect(engine.catchingUp).toBe(false)
      // The check that nothing was missed still runs, without a word.
      expect(asked(client)).toBe(1)
      await vi.advanceTimersByTimeAsync(2_500)
      expect(asked(client)).toBe(2)
      expect(engine.catchingUp).toBe(false)
      await engine.stop()
    })

    it("ends when a server keeps finding updates and never sends a hint", async () => {
      const { engine, client } = createEngine()
      client.discoveries = Array.from({ length: 50 }, () => true)
      await engine.connectionOpened()
      await vi.advanceTimersByTimeAsync(5_000)
      expect(engine.catchingUp).toBe(true)
      await vi.advanceTimersByTimeAsync(60_000)
      expect(engine.catchingUp).toBe(false)
      expect(asked(client)).toBe(4)
      await engine.stop()
    })

    it("ends when a chat it found cannot be fetched, and when the connection drops", async () => {
      const { engine, client } = createEngine(undefined, undefined, undefined, { maxRetryAttempts: 2 })
      client.discoveries = [true, true]
      client.chatUpdates = () => {
        throw new Error("refused")
      }
      await engine.connectionOpened()
      await engine.processPush([hint(1)])
      await vi.advanceTimersByTimeAsync(30_000)
      expect(engine.catchingUp).toBe(true)
      await vi.advanceTimersByTimeAsync(60_000)
      expect(engine.stalledBuckets()).toMatchObject([{ key: { kind: "chat" } }])
      expect(engine.catchingUp).toBe(false)

      await engine.connectionOpened()
      expect(engine.catchingUp).toBe(true)
      engine.connectionInterrupted()
      await vi.advanceTimersByTimeAsync(60_000)
      expect(engine.catchingUp).toBe(false)
      await engine.stop()
    })

    describe("live updates while discovery has not answered", () => {
      const olderChange = 1_600_000
      const liveDate = 1_990_000
      const serverNow = 1_995_000

      /** A server where chat 10 changed while this client was away, scanning from the asked date on as the real one does. */
      const awayServer = () => {
        const client = new FakeSyncClient()
        const answer = client.callRpc.bind(client)
        const server = { client, refuse: false, asked: [] as number[], engine: undefined as SyncEngine | undefined }
        client.callRpc = (async (method: Method, input: RpcCall["input"]) => {
          if (method !== Method.GET_UPDATES_STATE || input.oneofKind !== "getUpdatesState") return answer(method, input)
          if (server.refuse) throw new Error("refused")
          const date = Number(input.getUpdatesState.date)
          server.asked.push(date)
          const updatesFound = date <= olderChange
          if (updatesFound) void server.engine?.processPush([hint(1)])
          return {
            oneofKind: "getUpdatesState" as const,
            getUpdatesState: { date: BigInt(serverNow), updatesFound, seq: 0 },
          }
        }) as typeof client.callRpc
        client.chatUpdates = () => ({
          oneofKind: "getUpdates",
          getUpdates: {
            updates: [{ ...messageUpdate(1, 101), date: BigInt(olderChange) }],
            seq: 1n,
            date: BigInt(olderChange),
            final: true,
            resultType: GetUpdatesResult_ResultType.SLICE,
            skippedSequences: [],
          },
        })
        return server
      }

      const otherPeer = { type: { oneofKind: "chat" as const, chat: { chatId: 20n } } }
      const live = () => {
        const update = messageUpdate(2, 202)
        if (update.update.oneofKind !== "newMessage") throw new Error("not a message")
        const message = { ...update.update.newMessage.message!, chatId: 20n, peerId: otherPeer }
        return { ...update, date: BigInt(liveDate), update: { oneofKind: "newMessage" as const, newMessage: { message } } }
      }

      const boot = async (lastSyncDate: number) => {
        const server = awayServer()
        const storage = new MemorySyncStorage()
        await storage.setState({ lastSyncDate })
        await storage.setBucketState({ kind: "chat", peer: otherPeer }, { seq: 1, date: 1_000 })
        const db = new Db({ autoHydrate: false })
        const open = async () => {
          const { engine } = createEngine(db, storage, server.client, { now: () => 2_000_000 })
          server.engine = engine
          await engine.connectionOpened()
          return engine
        }
        const has = (chat: number, message: number) =>
          db.get(db.ref(DbObjectKind.Message, messageKey(chatId(chat), messageId(message)))) != null
        return { server, storage, open, has }
      }

      const ends = ["its own retry", "Try Again", "a reload"] as const
      for (const end of ends) {
        it(`a request the server refused, then ${end}: the older chat change is still fetched`, async () => {
          const { server, storage, open, has } = await boot(1_500_000)
          server.refuse = true
          let engine = await open()
          await vi.advanceTimersByTimeAsync(end === "Try Again" ? 10 * 60_000 : 9_000)
          await engine.processPush([live()])
          await vi.advanceTimersByTimeAsync(0)
          // The live message shows at once; only the date waits.
          expect(has(20, 202)).toBe(true)
          expect((await storage.getState()).lastSyncDate).toBe(1_500_000)

          server.refuse = false
          if (end === "Try Again") engine.retryStalledBuckets()
          if (end === "a reload") {
            await engine.stop()
            engine = await open()
          }
          await vi.advanceTimersByTimeAsync(35_000)
          expect(server.asked[0]).toBe(1_500_000)
          expect(has(10, 101)).toBe(true)
          expect((await storage.getState()).lastSyncDate).toBe(serverNow - 15)
          await engine.stop()
        })
      }

      it("a starting date that could not be stored, then its own retry: the older chat change is still fetched", async () => {
        const { server, storage, open, has } = await boot(100)
        const setState = storage.setState.bind(storage)
        storage.setState = async () => false
        const engine = await open()
        await vi.advanceTimersByTimeAsync(9_000)
        storage.setState = setState
        await engine.processPush([live()])
        await vi.advanceTimersByTimeAsync(35_000)
        expect(has(20, 202)).toBe(true)
        expect(server.asked[0]).toBeLessThan(olderChange)
        expect(has(10, 101)).toBe(true)
        expect((await storage.getState()).lastSyncDate).toBe(serverNow - 15)
        await engine.stop()
      })

      it("a live update newer than the answer still counts once discovery answers", async () => {
        const { engine, client, storage } = createEngine()
        await storage.setState({ lastSyncDate: 500 })
        const answer = client.callRpc.bind(client)
        let release!: () => void
        const held = new Promise<void>((resolve) => (release = resolve))
        client.callRpc = (async (method: Method, input: RpcCall["input"]) => {
          if (method === Method.GET_UPDATES_STATE) await held
          return answer(method, input)
        }) as typeof client.callRpc
        await engine.connectionOpened()
        await engine.processPush([{ ...messageUpdate(1, 101), date: 5_000n }])
        await vi.advanceTimersByTimeAsync(0)
        expect((await storage.getState()).lastSyncDate).toBe(500)
        release()
        await vi.advanceTimersByTimeAsync(0)
        expect((await storage.getState()).lastSyncDate).toBe(5_000 - 15)
        await engine.stop()
      })
    })

    it("recovers when the sync state could not be read as the connection opened", async () => {
      const db = new Db({ autoHydrate: false })
      const hydrateKinds = db.hydrateKinds.bind(db)
      let refuse = true
      db.hydrateKinds = async (kinds) => {
        if (refuse) throw new Error("read failed")
        return hydrateKinds(kinds)
      }
      const { engine, client } = createEngine(db, new DbSyncStorage(db))
      await engine.connectionOpened().catch(() => undefined)
      refuse = false
      await vi.advanceTimersByTimeAsync(70_000)
      expect(asked(client)).toBe(1)
      expect(engine.stalledBuckets()).toEqual([])
      expect(engine.catchingUp).toBe(false)
      await engine.stop()
    })
  })

  it("reconciles both candidates without guessing an ambiguous bucket cursor", async () => {
    const context = createEngine()
    await context.engine.connectionOpened()
    await context.engine.idle()
    context.client.calls.length = 0

    await context.engine.processPush([
      Update.create({
        seq: 1,
        date: 1_001n,
        update: {
          oneofKind: "participantDelete",
          participantDelete: {
            chatId: 10n,
            userId: 7n,
          },
        },
      }),
    ])
    await context.engine.idle()

    const fetchedBucketKinds = context.client.calls
      .filter(
        ({ method, input }) =>
          method === Method.GET_UPDATES &&
          input.oneofKind === "getUpdates",
      )
      .map(
        ({ input }) =>
          input.oneofKind === "getUpdates"
            ? input.getUpdates.bucket?.type.oneofKind
            : undefined,
      )
    expect(fetchedBucketKinds).toContain("user")
    expect(fetchedBucketKinds).toContain("chat")
    expect(await context.storage.getBucketState(chatKey)).toEqual({
      seq: 0,
      date: 0,
    })
    // The update itself is applied (participants have a model since schema
    // version 4); only the cursor is left alone.
    expect(
      context.db.queryCollection(
        DbQueryPlanType.Objects,
        DbObjectKind.DeferredUpdate,
      ),
    ).toHaveLength(0)
    await context.engine.stop()
  })

  it("does not advance a cursor for a page with an unaccounted gap", async () => {
    const context = createEngine()
    context.client.chatUpdates = () => ({
      oneofKind: "getUpdates",
      getUpdates: {
        updates: [messageUpdate(2, 102)],
        seq: 2n,
        date: 1_002n,
        final: true,
        resultType: GetUpdatesResult_ResultType.SLICE,
        skippedSequences: [],
      },
    })

    await context.engine.connectionOpened()
    await context.engine.processPush([hint(2)])
    await context.engine.idle()

    expect(await context.storage.getBucketState(chatKey)).toEqual({
      seq: 0,
      date: 0,
    })
    await context.engine.stop()
  })

  it("does not advance a cursor when object persistence fails", async () => {
    const messageStorage: InlinePersistenceCollection<Message> = {
      init: async () => {},
      get: async () => undefined,
      getAll: async () => [],
      put: async () => {
        throw new Error("disk full")
      },
      delete: async () => {},
      deleteAllByChatId: async () => {},
    }
    const db = new Db({
      autoHydrate: false,
      storageByKind: {
        [DbObjectKind.Message]: messageStorage,
      },
    })
    const context = createEngine(db)
    context.client.chatUpdates = () => ({
      oneofKind: "getUpdates",
      getUpdates: {
        updates: [messageUpdate(1, 101)],
        seq: 1n,
        date: 1_001n,
        final: true,
        resultType: GetUpdatesResult_ResultType.SLICE,
        skippedSequences: [],
      },
    })

    await context.engine.connectionOpened()
    await context.engine.processPush([hint(1)])
    await context.engine.idle()

    expect(await context.storage.getBucketState(chatKey)).toEqual({
      seq: 0,
      date: 0,
    })
    await context.engine.stop()
  })

  it("rolls back a page and its cursor when one update is unclassifiable", async () => {
    const context = createEngine()
    context.db.insert({
      kind: DbObjectKind.Chat,
      id: chatId(10),
      title: "Before",
    })
    context.client.chatUpdates = () => ({
      oneofKind: "getUpdates",
      getUpdates: {
        updates: [
          Update.create({
            seq: 1,
            date: 1_001n,
            update: {
              oneofKind: "chatInfo",
              chatInfo: {
                chatId: 10n,
                title: "Must roll back",
              },
            },
          }),
          Update.create({
            seq: 2,
            date: 1_002n,
          }),
        ],
        seq: 2n,
        date: 1_002n,
        final: true,
        resultType: GetUpdatesResult_ResultType.SLICE,
        skippedSequences: [],
      },
    })

    await context.engine.connectionOpened()
    await context.engine.processPush([hint(2)])
    await context.engine.idle()

    expect(
      context.db.get(
        context.db.ref(DbObjectKind.Chat, chatId(10)),
      )?.title,
    ).toBe("Before")
    expect(await context.storage.getBucketState(chatKey)).toEqual({
      seq: 0,
      date: 0,
    })
    await context.engine.stop()
  })

  it("repairs a cold chat with a bounded current-state snapshot", async () => {
    const context = createEngine()
    context.client.chatUpdates = () => ({
      oneofKind: "getUpdates",
      getUpdates: {
        updates: [],
        seq: 500n,
        date: 2_500n,
        final: true,
        resultType: GetUpdatesResult_ResultType.TOO_LONG,
        skippedSequences: [],
      },
    })
    context.client.chatSnapshot = {
      oneofKind: "getChat",
      getChat: {
        chat: {
          id: 10n,
          title: "Repaired thread",
          peerId: chatPeer,
        },
        dialog: {
          chatId: 10n,
          peer: chatPeer,
          open: true,
        },
        pinnedMessageIds: [],
        messages: [],
      },
    }
    context.client.chatHistory = {
      oneofKind: "getChatHistory",
      getChatHistory: {
        messages: [
          {
            id: 500n,
            chatId: 10n,
            peerId: chatPeer,
            fromId: 7n,
            out: false,
            date: 2_500n,
            message: "Latest",
          },
        ],
      },
    }

    await context.engine.connectionOpened()
    await context.engine.processPush([hint(500)])
    await context.engine.idle()

    expect(
      context.db.get(context.db.ref(DbObjectKind.Chat, chatId(10)))?.title,
    ).toBe(
      "Repaired thread",
    )
    expect(
      context.db.get(
        context.db.ref(
          DbObjectKind.Message,
          messageKey(chatId(10), messageId(500)),
        ),
      )?.message,
    ).toBe("Latest")
    expect(await context.storage.getBucketState(chatKey)).toEqual({
      seq: 500,
      date: 2_500,
    })
    await context.engine.stop()
  })

  it("drops what a repair shows is gone, and keeps a message sent meanwhile", async () => {
    const context = createEngine()
    const { db } = context
    const id = chatId(10)
    const stored = (message: number, date: number) =>
      db.insert({ kind: DbObjectKind.Message, id: messageKey(id, messageId(message)), messageId: messageId(message), chatId: id, fromId: userId(7), date, message: `message ${message}` })
    db.insert({ kind: DbObjectKind.Chat, id, title: "Thread", lastMsgId: messageId(7), date: 1_007 })
    for (const message of [5, 6, 7]) stored(message, 1_000 + message)

    context.client.chatUpdates = () => ({
      oneofKind: "getUpdates",
      getUpdates: { updates: [], seq: 500n, date: 2_500n, final: true, resultType: GetUpdatesResult_ResultType.TOO_LONG, skippedSequences: [] },
    })
    // Messages 6 and 7 were deleted, and the server no longer has the records that say so.
    context.client.chatSnapshot = {
      oneofKind: "getChat",
      getChat: { chat: { id: 10n, title: "Thread", peerId: chatPeer, date: 900n, lastMsgId: 5n }, dialog: { chatId: 10n, peer: chatPeer }, pinnedMessageIds: [], messages: [] },
    }
    const history = {
      oneofKind: "getChatHistory" as const,
      getChatHistory: { messages: [{ id: 5n, chatId: 10n, peerId: chatPeer, fromId: 7n, out: false, date: 1_005n, message: "message 5" }] },
    }
    const last = () => db.get(db.ref(DbObjectKind.Chat, id))
    const has = (message: number) => db.get(db.ref(DbObjectKind.Message, messageKey(id, messageId(message)))) != null

    context.client.chatHistory = history
    await context.engine.connectionOpened()
    await context.engine.processPush([hint(500)])
    await context.engine.idle()
    expect([5, 6, 7].map(has)).toEqual([true, false, false])
    expect(last()).toMatchObject({ lastMsgId: messageId(5), date: 1_005 })

    // Again, and the answer to a send comes between the snapshot's calls.
    await context.storage.setBucketState(chatKey, { seq: 500, date: 2_500 })
    stored(6, 1_006)
    db.update({ ...last()!, lastMsgId: messageId(6), date: 1_006 })
    context.client.chatUpdates = () => ({
      oneofKind: "getUpdates",
      getUpdates: { updates: [], seq: 900n, date: 2_900n, final: true, resultType: GetUpdatesResult_ResultType.TOO_LONG, skippedSequences: [] },
    })
    Object.defineProperty(context.client, "chatHistory", {
      get: () => {
        if (!has(8)) {
          stored(8, 1_008)
          db.update({ ...last()!, lastMsgId: messageId(8), date: 1_008 })
        }
        return history
      },
    })
    await context.engine.processPush([hint(900)])
    await context.engine.idle()
    expect([5, 6, 8].map(has)).toEqual([true, false, true])
    expect(last()).toMatchObject({ lastMsgId: messageId(8), date: 1_008 })
    await context.engine.stop()
  })
})
