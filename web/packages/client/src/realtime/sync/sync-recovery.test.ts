import {
  GetUpdatesResult_ResultType,
  Method,
  SyncSkippedSequence_Reason,
  type RpcCall,
  type RpcResult,
} from "@inline-chat/protocol/core"
import { chatId, messageId, spaceId, userId } from "@inline/ids"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { Db } from "../../database"
import { HISTORY_TOP } from "../../database/history-coverage"
import { DbObjectKind, messageKey, spaceMemberKey } from "../../database/models"
import { getDialogId } from "../transactions/mappers"
import { changeDialog } from "../updates/dialog-state"
import { MemorySyncStorage } from "./sync-storage"
import {
  SyncEngine,
  type SyncBucketStall,
  type SyncRpcClient,
} from "./sync-engine"

type Handler = (
  input: RpcCall["input"],
) => RpcResult["result"] | Promise<RpcResult["result"]>

/** A scripted server end: one handler per method, every call recorded. */
class ScriptedClient implements SyncRpcClient {
  readonly calls: Array<{ method: Method; input: RpcCall["input"] }> = []
  readonly handlers = new Map<Method, Handler>()

  constructor() {
    this.handlers.set(Method.GET_UPDATES_STATE, () => ({
      oneofKind: "getUpdatesState",
      getUpdatesState: { date: 2_000n, updatesFound: false },
    }))
    this.handlers.set(Method.GET_UPDATES, (input) => ({
      oneofKind: "getUpdates",
      getUpdates: {
        updates: [],
        seq:
          input.oneofKind === "getUpdates"
            ? input.getUpdates.startSeq
            : 0n,
        date: 0n,
        final: true,
        resultType: GetUpdatesResult_ResultType.EMPTY,
        skippedSequences: [],
      },
    }))
  }

  async callRpc(method: Method, input: RpcCall["input"]) {
    this.calls.push({ method, input })
    const handler = this.handlers.get(method)
    if (!handler) throw new Error(`unexpected method ${method}`)
    return await handler(input)
  }

  count(method: Method, bucket?: "user" | "space" | "chat") {
    return this.calls.filter(
      (call) =>
        call.method === method &&
        (bucket == null ||
          (call.input.oneofKind === "getUpdates" &&
            call.input.getUpdates.bucket?.type.oneofKind === bucket)),
    ).length
  }
}

const tooLong = (seq: number): RpcResult["result"] => ({
  oneofKind: "getUpdates",
  getUpdates: {
    updates: [],
    seq: BigInt(seq),
    date: 1_500n,
    final: false,
    resultType: GetUpdatesResult_ResultType.TOO_LONG,
    skippedSequences: [],
  },
})

const createEngine = (options: { maxRetryAttempts?: number } = {}) => {
  const db = new Db({ autoHydrate: false })
  const storage = new MemorySyncStorage()
  const client = new ScriptedClient()
  const stalls: SyncBucketStall[] = []
  const engine = new SyncEngine({
    db,
    storage,
    client,
    now: () => 10_000,
    retryDelaysMs: [1_000, 2_000, 4_000],
    onBucketStalled: (stall) => stalls.push(stall),
    ...options,
  })
  return { db, storage, client, engine, stalls }
}

/** The history of chat 10 is too long to read: it is read as it is now, with the newest of its messages. */
const repairChat = async (context: ReturnType<typeof createEngine>, now: { last: number; messages: number }) => {
  const peer = { type: { oneofKind: "chat" as const, chat: { chatId: 10n } } }
  context.client.handlers.set(Method.GET_UPDATES, (input) =>
    input.oneofKind === "getUpdates" && input.getUpdates.bucket?.type.oneofKind === "chat"
      ? tooLong(400)
      : {
          oneofKind: "getUpdates",
          getUpdates: {
            updates: [],
            seq: input.oneofKind === "getUpdates" ? input.getUpdates.startSeq : 0n,
            date: 0n,
            final: true,
            resultType: GetUpdatesResult_ResultType.EMPTY,
            skippedSequences: [],
          },
        },
  )
  context.client.handlers.set(Method.GET_CHAT, () => ({
    oneofKind: "getChat",
    getChat: {
      chat: { id: 10n, title: "Repaired", lastMsgId: BigInt(now.last), peerId: peer },
      dialog: { peer, chatId: 10n, readMaxId: 250n, unreadCount: 50 },
      pinnedMessageIds: [],
      messages: [],
    } as never,
  }))
  context.client.handlers.set(Method.GET_CHAT_HISTORY, () => ({
    oneofKind: "getChatHistory",
    getChatHistory: {
      messages: Array.from({ length: now.messages }, (_, index) => ({
        id: BigInt(now.last - index),
        chatId: 10n,
        fromId: 2n,
        peerId: peer,
        out: false,
        date: BigInt(2_000 + now.last - index),
        message: `m${now.last - index}`,
      })),
    } as never,
  }))

  await context.engine.connectionOpened()
  await context.engine.processPush([
    {
      update: {
        oneofKind: "chatHasNewUpdates",
        chatHasNewUpdates: { chatId: 10n, peerId: peer, updateSeq: 400 },
      },
    } as never,
  ])
  await context.engine.idle()
}

const noSettings = () => ({ oneofKind: "getUserSettings" as const, getUserSettings: {} })

describe("SyncEngine bounded recovery", () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it("replaces an account whose history is too long to replay with a snapshot of it at once", async () => {
    const context = createEngine()
    context.client.handlers.set(Method.GET_UPDATES, () => tooLong(20_000))
    context.client.handlers.set(Method.GET_UPDATES_STATE, (input) => ({
      oneofKind: "getUpdatesState",
      getUpdatesState:
        input.oneofKind === "getUpdatesState" &&
        input.getUpdatesState.date == null
          ? { date: 3_000n, seq: 20_004 }
          : { date: 2_000n, updatesFound: false },
    }))
    context.client.handlers.set(Method.GET_CHATS, () => ({
      oneofKind: "getChats",
      getChats: {
        dialogs: [],
        chats: [{ id: 10n, title: "Repaired", date: 2_900n }],
        spaces: [],
        users: [{ id: 8n, firstName: "Dena" }],
        messages: [],
        folders: [],
      } as never,
    }))
    context.client.handlers.set(Method.GET_USER_SETTINGS, noSettings)
    context.client.handlers.set(Method.GET_ME, () => ({
      oneofKind: "getMe",
      getMe: { user: { id: 7n, firstName: "Mo" } } as never,
    }))

    context.db.admitHistoryPage(chatId(10), [[1n, 100n]], [])
    expect(context.db.historyCoverage(chatId(10))).toEqual([[1n, 100n]])

    await context.engine.connectionOpened()
    await context.engine.idle()

    // invariant 5: a catalog proves no history, and the gap may have hidden
    // chat-bucket work, so the chat's coverage starts over.
    expect(context.db.historyCoverage(chatId(10))).toEqual([])

    // Not in slices: the lists would go through every state the account was in.
    expect(context.client.count(Method.GET_UPDATES, "user")).toBe(1)
    expect(context.client.count(Method.GET_CHATS)).toBe(1)
    expect(context.client.count(Method.GET_ME)).toBe(1)
    expect(context.client.count(Method.GET_USER_SETTINGS)).toBe(1)
    expect(
      await context.storage.getBucketState({ kind: "user" }),
    ).toEqual({ seq: 20_004, date: 3_000 })
    expect(
      context.db.get(context.db.ref(DbObjectKind.Chat, chatId(10)))?.title,
    ).toBe("Repaired")
    expect(
      context.db.get(context.db.ref(DbObjectKind.User, userId(7)))
        ?.firstName,
    ).toBe("Mo")
    expect(context.engine.stalledBuckets()).toEqual([])
    await context.engine.stop()
  })

  it("reads the chat list again when a chat in it changed here while it was on its way", async () => {
    const context = createEngine()
    const { client, db } = context
    client.handlers.set(Method.GET_UPDATES, () => tooLong(20_000))
    client.handlers.set(Method.GET_UPDATES_STATE, () => ({
      oneofKind: "getUpdatesState",
      getUpdatesState: { date: 3_000n, updatesFound: true, seq: 20_004 },
    }))
    client.handlers.set(Method.GET_USER_SETTINGS, () => {
      throw new Error("no answer")
    })
    client.handlers.set(Method.GET_ME, () => ({ oneofKind: "getMe", getMe: { user: { id: 7n, firstName: "Mo" } } as never }))
    const dialog = db.ref(DbObjectKind.Dialog, getDialogId({ peerThreadId: chatId(10) }))
    db.insert({ kind: DbObjectKind.Chat, id: chatId(10) })
    db.insert({ kind: DbObjectKind.Dialog, id: dialog.id, chatId: chatId(10), peerThreadId: chatId(10) })
    client.handlers.set(Method.GET_CHATS, () => {
      // A notice from before the list, taken in after the list was asked for. The records of both are gone.
      if (client.count(Method.GET_CHATS) === 1) changeDialog(db, db.get(dialog)!, { archived: false })
      const peer = { type: { oneofKind: "chat", chat: { chatId: 10n } } }
      return {
        oneofKind: "getChats",
        getChats: {
          dialogs: [{ peer, chatId: 10n, archived: true }],
          chats: [{ id: 10n, title: "Plan", date: 2_900n, peerId: peer }],
          spaces: [],
          users: [],
          messages: [],
          folders: [],
        } as never,
      }
    })
    await context.engine.connectionOpened()
    await context.engine.idle()
    expect(client.count(Method.GET_CHATS)).toBe(2)
    expect(db.get(dialog)?.archived).toBe(true)
    await context.engine.stop()
  })

  it("keeps what the chat list says against the copy of a chat that was asked for before it", async () => {
    const context = createEngine()
    const { client, db } = context
    const peer = { type: { oneofKind: "chat" as const, chat: { chatId: 10n } } }
    const chat = { id: 10n, title: "Plan", date: 2_900n, lastMsgId: 3n, peerId: peer }
    const copy = { peer, chatId: 10n, readMaxId: 3n, unreadCount: 0 }
    const dialog = db.ref(DbObjectKind.Dialog, getDialogId({ peerThreadId: chatId(10) }))
    db.insert({ kind: DbObjectKind.Chat, id: chatId(10), lastMsgId: messageId(3) })
    db.insert({ kind: DbObjectKind.Dialog, id: dialog.id, chatId: chatId(10), peerThreadId: chatId(10), readMaxId: messageId(3), unreadCount: 0 })
    // The histories of the account and of the chat are too long to read, so both are read as they are now. The chat
    // comes first, is archived and marked as unread elsewhere then, and is stored last.
    client.handlers.set(Method.GET_UPDATES, () => tooLong(400))
    client.handlers.set(Method.GET_UPDATES_STATE, () => ({
      oneofKind: "getUpdatesState",
      getUpdatesState: { date: 3_000n, updatesFound: true, seq: 400 },
    }))
    client.handlers.set(Method.GET_USER_SETTINGS, noSettings)
    client.handlers.set(Method.GET_ME, () => ({ oneofKind: "getMe", getMe: { user: { id: 7n, firstName: "Mo" } } as never }))
    client.handlers.set(Method.GET_CHATS, () => ({
      oneofKind: "getChats",
      getChats: {
        dialogs: [{ ...copy, archived: true, unreadMark: true }],
        chats: [chat],
        spaces: [],
        users: [],
        messages: [],
        folders: [],
      } as never,
    }))
    client.handlers.set(Method.GET_CHAT, () => ({
      oneofKind: "getChat",
      getChat: { chat, dialog: { ...copy, archived: false, unreadMark: false }, pinnedMessageIds: [], messages: [] } as never,
    }))
    let answerHistory = () => {}
    client.handlers.set(
      Method.GET_CHAT_HISTORY,
      () =>
        new Promise((resolve) => {
          answerHistory = () => resolve({ oneofKind: "getChatHistory", getChatHistory: { messages: [] } as never })
        }),
    )
    await context.engine.connectionOpened()
    await context.engine.processPush([
      { update: { oneofKind: "chatHasNewUpdates", chatHasNewUpdates: { chatId: 10n, peerId: peer, updateSeq: 400 } } } as never,
    ])
    await vi.waitFor(() => expect(db.get(dialog)).toMatchObject({ archived: true, unreadMark: true }))
    expect(client.count(Method.GET_CHAT_HISTORY)).toBe(1)
    answerHistory()
    await context.engine.idle()
    expect(await context.storage.getBucketState({ kind: "chat", peer })).toMatchObject({ seq: 400 })
    expect(db.get(dialog)).toMatchObject({ archived: true, unreadMark: true })
    await context.engine.stop()
  })

  it("invariant 5: a chat repair resets coverage and certifies only its latest page", async () => {
    const context = createEngine()
    context.db.insert({ kind: DbObjectKind.Chat, id: chatId(10), lastMsgId: messageId(100) })
    context.db.admitHistoryPage(chatId(10), [[1n, 100n]], [])
    await repairChat(context, { last: 300, messages: 50 })
    expect(context.client.count(Method.GET_CHAT_HISTORY)).toBe(1)
    // The old [1, 100] is gone: the bucket skipped history it never saw.
    expect(context.db.historyCoverage(chatId(10))).toEqual([[251n, HISTORY_TOP]])
    await context.engine.stop()
  })

  it("a chat repair takes away what was deleted, also when a copy of the chat came first", async () => {
    const context = createEngine()
    // The copy says 3 is the last one now. Its deletions are in the history that is too long to read.
    context.db.insert({ kind: DbObjectKind.Chat, id: chatId(10), lastMsgId: messageId(3) })
    for (const id of [1, 2, 3, 4, 5]) {
      context.db.insert({
        kind: DbObjectKind.Message,
        id: messageKey(chatId(10), messageId(id)),
        messageId: messageId(id),
        chatId: chatId(10),
        fromId: userId(2),
        out: false,
        date: 2_000 + id,
        message: `m${id}`,
      })
    }
    await repairChat(context, { last: 3, messages: 3 })
    const stored = [1, 2, 3, 4, 5].filter((id) => context.db.get(context.db.ref(DbObjectKind.Message, messageKey(chatId(10), messageId(id)))))
    expect(stored).toEqual([1, 2, 3])
    await context.engine.stop()
  })

  it("repairs a space bucket that the server marks snapshot-repair-required", async () => {
    const context = createEngine()
    context.client.handlers.set(Method.GET_UPDATES, (input) => {
      if (
        input.oneofKind === "getUpdates" &&
        input.getUpdates.bucket?.type.oneofKind === "space"
      ) {
        return {
          oneofKind: "getUpdates",
          getUpdates: {
            updates: [],
            seq: 3n,
            date: 1_700n,
            final: true,
            resultType: GetUpdatesResult_ResultType.SLICE,
            skippedSequences: [1, 2, 3].map((seq) => ({
              seq: BigInt(seq),
              reason:
                seq === 2
                  ? SyncSkippedSequence_Reason.SNAPSHOT_REPAIR_REQUIRED
                  : SyncSkippedSequence_Reason.IRRELEVANT_TO_BUCKET,
            })),
          },
        }
      }
      return {
        oneofKind: "getUpdates",
        getUpdates: {
          updates: [],
          seq: input.oneofKind === "getUpdates" ? input.getUpdates.startSeq : 0n,
          date: 0n,
          final: true,
          resultType: GetUpdatesResult_ResultType.EMPTY,
          skippedSequences: [],
        },
      }
    })
    context.client.handlers.set(Method.GET_SPACE, () => ({
      oneofKind: "getSpace",
      getSpace: {
        space: { id: 4n, name: "Repaired space", date: 1_600n },
        membership: {
          id: 70n,
          spaceId: 4n,
          userId: 1n,
          role: 1,
          date: 1_500n,
          canAccessPublicChats: true,
        },
        settings: { spaceId: 4n, gridEnabled: true },
      } as never,
    }))

    await context.engine.connectionOpened()
    await context.engine.processPush([
      {
        update: {
          oneofKind: "spaceHasNewUpdates",
          spaceHasNewUpdates: { spaceId: 4n, updateSeq: 3 },
        },
      } as never,
    ])
    await context.engine.idle()

    expect(context.client.count(Method.GET_SPACE)).toBe(1)
    expect(
      await context.storage.getBucketState({
        kind: "space",
        spaceId: spaceId(4),
      }),
    ).toEqual({ seq: 3, date: 1_700 })
    expect(
      context.db.get(context.db.ref(DbObjectKind.Space, spaceId(4))),
    ).toMatchObject({
      name: "Repaired space",
      // The account's membership and the settings come with the snapshot;
      // the roster does not.
      gridEnabled: true,
      memberRosterComplete: false,
    })
    expect(
      context.db.get(context.db.ref(DbObjectKind.SpaceMember, spaceMemberKey(spaceId(4), userId(1)))),
    ).toMatchObject({ memberId: "70", role: "admin", canAccessPublicChats: true })
    await context.engine.stop()
  })

  it("stops a bucket that cannot be repaired in a visible state instead of retrying", async () => {
    const context = createEngine()
    // A server without the user sequence in getUpdatesState cannot give a
    // repair checkpoint.
    context.client.handlers.set(Method.GET_UPDATES, () => tooLong(20_000))

    await context.engine.connectionOpened()
    await context.engine.idle()
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    await context.engine.idle()

    expect(context.client.count(Method.GET_UPDATES, "user")).toBe(1)
    expect(context.stalls).toHaveLength(1)
    expect(context.engine.stalledBuckets()).toMatchObject([
      { bucketId: "user", reason: "repair-unavailable", attempts: 1 },
    ])
    await context.engine.stop()
  })

  it("does not spin when the server declares a bucket complete below its own hint", async () => {
    const context = createEngine({ maxRetryAttempts: 3 })
    await context.engine.connectionOpened()
    await context.engine.idle()
    const before = context.client.count(Method.GET_UPDATES, "user")

    // The default server answers every page as final at the start sequence.
    await context.engine.processPush([
      {
        update: {
          oneofKind: "userHasNewUpdates",
          userHasNewUpdates: { updateSeq: 9 },
        },
      } as never,
    ])
    await context.engine.idle()
    expect(context.client.count(Method.GET_UPDATES, "user") - before).toBe(1)

    await vi.advanceTimersByTimeAsync(60_000)
    await context.engine.idle()
    expect(context.client.count(Method.GET_UPDATES, "user") - before).toBe(3)
    expect(context.engine.stalledBuckets()).toMatchObject([
      { bucketId: "user", reason: "retry-limit", attempts: 3 },
    ])
    await context.engine.stop()
  })

  it("caps a failing bucket's retries and stalls it until the next connection", async () => {
    const context = createEngine({ maxRetryAttempts: 4 })
    context.client.handlers.set(Method.GET_UPDATES, () => {
      throw new Error("RPC timed out")
    })

    await context.engine.connectionOpened()
    await context.engine.idle()
    expect(context.client.count(Method.GET_UPDATES, "user")).toBe(1)

    // Backoff 1s, 2s, 4s: three retries, then the cap.
    await vi.advanceTimersByTimeAsync(1_000)
    await context.engine.idle()
    expect(context.client.count(Method.GET_UPDATES, "user")).toBe(2)
    await vi.advanceTimersByTimeAsync(2_000)
    await context.engine.idle()
    await vi.advanceTimersByTimeAsync(4_000)
    await context.engine.idle()
    expect(context.client.count(Method.GET_UPDATES, "user")).toBe(4)
    expect(context.engine.stalledBuckets()).toMatchObject([
      { bucketId: "user", reason: "retry-limit", attempts: 4 },
    ])

    // Nothing runs any more on this connection, hints included.
    await vi.advanceTimersByTimeAsync(60 * 60_000)
    await context.engine.processPush([
      {
        update: {
          oneofKind: "userHasNewUpdates",
          userHasNewUpdates: { updateSeq: 9 },
        },
      } as never,
    ])
    await context.engine.idle()
    expect(context.client.count(Method.GET_UPDATES, "user")).toBe(4)
    expect(context.stalls).toHaveLength(1)

    // A new connection gets a fresh budget, and a recovered server clears it.
    context.client.handlers.delete(Method.GET_UPDATES)
    context.client.handlers.set(Method.GET_UPDATES, (input) => ({
      oneofKind: "getUpdates",
      getUpdates: {
        updates: [],
        seq: input.oneofKind === "getUpdates" ? input.getUpdates.startSeq : 0n,
        date: 0n,
        final: true,
        resultType: GetUpdatesResult_ResultType.EMPTY,
        skippedSequences: [],
      },
    }))
    context.engine.connectionInterrupted()
    await context.engine.connectionOpened()
    await context.engine.idle()
    expect(context.client.count(Method.GET_UPDATES, "user")).toBe(5)
    expect(context.engine.stalledBuckets()).toEqual([])
    await context.engine.stop()
  })
})
