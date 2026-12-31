import { GlobalMessageSearchHit, GlobalSearchExcerpt_Field, Method, RpcError_Code, type RpcCall } from "@inline-chat/protocol/core"
import { newClientKey, type Patch, type RemoteSearchResource } from "@inline/core-protocol"
import { chatId as makeChatId } from "@inline/ids"
import { afterEach, describe, expect, it } from "vitest"
import { ModelHost } from "./model-host"

/**
 * Server search against the real host: `searchServerMessages` (hits with
 * ranges, paging, the exact count), `searchUsers` and `searchAllMessages`
 * (every chat, pages, names of unknown chats), as request and answer;
 * offline and malformed requests fail at once; a replaced request never
 * delivers; nothing is written to the replica.
 */

const chat = makeChatId(10)

const running: ModelHost[] = []
afterEach(async () => {
  for (const host of running.splice(0)) await host.dispose()
})

const boot = async () => {
  const mh = new ModelHost()
  running.push(mh)
  mh.model.addUser(2n, "Ada Lovelace")
  mh.model.addUser(3n, "Adam")
  mh.model.addUser(4n, "Bea")
  mh.model.addChat({ id: 10n, title: "Design", participants: [2n] })
  mh.model.postMessage({ chatId: 10n, fromId: 2n, text: "Deploy the app" })
  mh.model.postMessage({ chatId: 10n, fromId: 1n, text: "lunch?" })
  mh.model.postMessage({ chatId: 10n, fromId: 2n, text: "deploy notes are up" })
  await mh.seedDisk()
  await mh.start()
  return mh
}

const answer = (mh: ModelHost, sub: number) => {
  const value = mh.ui.state.resources.get(sub)
  return value?.kind === "remoteSearch" ? (value as RemoteSearchResource) : undefined
}
const done = (mh: ModelHost, sub: number) => answer(mh, sub)?.status === "done" || answer(mh, sub)?.status === "failed"
const result = (mh: ModelHost, sub: number) => {
  const value = answer(mh, sub)
  return value?.status === "done" ? value.result : undefined
}

describe("searchServerMessages", () => {
  it("answers hits newest first with ranges on their text, then pages by offset", async () => {
    const mh = await boot()
    const rowsBefore = await mh.disk.count("message")
    mh.ui.subscribeTo(5, { kind: "searchServerMessages", request: { chatId: chat, query: "deploy", limit: 1 } })
    await mh.until(() => done(mh, 5), "answer")
    expect(result(mh, 5)).toEqual({
      kind: "messages",
      chatId: chat,
      hits: [{ messageId: "3", fromId: "2", date: expect.any(Number), out: false, text: "deploy notes are up", ranges: [[0, 6]] }],
      nextOffsetId: "3",
    })
    mh.ui.subscribeTo(5, {
      kind: "searchServerMessages",
      request: { chatId: chat, query: "deploy", limit: 1, offsetId: "3" as never },
    })
    await mh.until(() => (result(mh, 5) as { hits?: { messageId: string }[] })?.hits?.[0]?.messageId === "1", "page 2")
    mh.ui.subscribeTo(5, { kind: "searchServerMessages", request: { chatId: chat, query: "deploy", countOnly: true } })
    await mh.until(() => result(mh, 5)?.kind === "count", "count")
    expect(result(mh, 5)).toEqual({ kind: "count", chatId: chat, count: 2 })
    await mh.synced()
    expect(await mh.disk.count("message")).toBe(rowsBefore)
  })

  it("a replaced request never delivers its answer", async () => {
    const mh = await boot()
    mh.transport.hold()
    mh.ui.subscribeTo(5, { kind: "searchServerMessages", request: { chatId: chat, query: "lunch" } })
    mh.ui.subscribeTo(5, { kind: "searchServerMessages", request: { chatId: chat, query: "deploy" } })
    const seen = mh.ui.patches.length
    await mh.settleUntil(mh.transport.release())
    await mh.until(() => done(mh, 5), "answer")
    const delivered = mh.ui.patches
      .slice(seen)
      .flatMap((patch: Patch) => patch.resources)
      .filter((change) => change.sub === 5 && change.value.kind === "remoteSearch" && change.value.status === "done")
    expect(delivered).toHaveLength(1)
    expect((result(mh, 5) as { hits: { text: string }[] }).hits.map((hit) => hit.text)).toEqual([
      "deploy notes are up",
      "Deploy the app",
    ])
  })

  it("fails at once offline or with too little to look for, without a request", async () => {
    const mh = await boot()
    const calls = () => mh.model.rpcLog.filter((entry) => entry.method === Method.SEARCH_MESSAGES).length
    mh.ui.subscribeTo(5, { kind: "searchServerMessages", request: { chatId: chat, query: "a" } })
    await mh.until(() => done(mh, 5), "answer")
    expect(answer(mh, 5)).toEqual({ kind: "remoteSearch", status: "failed", reason: "invalid" })
    mh.ui.post({ kind: "signal", signal: { kind: "online", online: false } })
    await mh.until(() => mh.ui.core(1)?.connection === "waitingForNetwork", "offline")
    mh.ui.subscribeTo(7, { kind: "searchServerMessages", request: { chatId: chat, query: "deploy" } })
    await mh.until(() => done(mh, 7), "answer")
    expect(answer(mh, 7)).toEqual({ kind: "remoteSearch", status: "failed", reason: "offline" })
    expect(calls()).toBe(0)
  })
})

describe("searchUsers", () => {
  it("answers people as user row values, not stored, without the account", async () => {
    const mh = await boot()
    const usersBefore = await mh.disk.count("user")
    mh.ui.subscribeTo(5, { kind: "searchUsers", request: { query: "@ada" } })
    await mh.until(() => done(mh, 5), "answer")
    expect(result(mh, 5)).toEqual({
      kind: "users",
      users: [
        { kind: "user", id: "2", firstName: "Ada Lovelace" },
        { kind: "user", id: "3", firstName: "Adam" },
      ],
    })
    expect(mh.ui.list(5)).toEqual([])
    await mh.synced()
    expect(await mh.disk.count("user")).toBe(usersBefore)
  })
})

describe("searchAllMessages", () => {
  /** Two chats the device has, without their old messages, and a thread it does not have. */
  const bootOld = async () => {
    const mh = new ModelHost()
    running.push(mh)
    mh.model.addUser(2n, "Ada")
    mh.model.addUser(3n, "Bea")
    mh.model.addChat({ id: 10n, title: "Design", participants: [2n] })
    await mh.seedDisk()
    // Everything from here on is on the server only.
    mh.model.postMessage({ chatId: 10n, fromId: 2n, text: "The umbrella is in the kitchen" })
    mh.model.postMessage({ chatId: 10n, fromId: 1n, text: "Which Umbrella?" })
    mh.model.postMessage({ chatId: 10n, fromId: 2n, text: "umbrellas are something else" })
    await mh.start()
    mh.model.addChat({ id: 20n, title: "Old plans", participants: [2n] })
    mh.model.chats.get(20n)!.messages.set(1n, { id: 1n, chatId: 20n, fromId: 2n, text: "An umbrella, again", date: 5n, reactions: [] })
    return mh
  }
  const ask = (mh: ModelHost, query: string, sub = 5) => mh.ui.subscribeTo(sub, { kind: "searchAllMessages", request: { query } })
  const hitsOf = (mh: ModelHost, sub = 5) => {
    const value = result(mh, sub)
    if (value?.kind !== "allMessages") throw new Error(`answer ${JSON.stringify(answer(mh, sub))}`)
    return value.hits
  }
  const count = (mh: ModelHost, method: Method) => mh.model.rpcLog.filter((entry) => entry.method === method).length
  const wireHit = (chatId: bigint, messageId: bigint, text = "umbrella") =>
    GlobalMessageSearchHit.create({
      peer: { type: { oneofKind: "chat", chat: { chatId } } },
      chatId,
      messageId,
      date: 100n + messageId,
      fromUserId: 2n,
      excerpts: [{ field: GlobalSearchExcerpt_Field.BODY, text, highlights: [{ offset: 0, length: 8 }] }],
    })
  /** The server's answers in turn; the last one stays. */
  const pages = (mh: ModelHost, answers: { hits: GlobalMessageSearchHit[]; nextCursor?: string }[]) => {
    const inputs: Extract<RpcCall["input"], { oneofKind: "searchMessagesGlobal" }>["searchMessagesGlobal"][] = []
    const before = mh.respond
    mh.respond = (method, input) => {
      if (input.oneofKind !== "searchMessagesGlobal") return before?.(method, input)
      inputs.push(input.searchMessagesGlobal)
      const page = answers[Math.min(inputs.length, answers.length) - 1]!
      return { result: { oneofKind: "searchMessagesGlobal", searchMessagesGlobal: { indexIncomplete: false, ...page } } }
    }
    return inputs
  }

  it("finds a whole word in messages that are not on this device, newest first, and stores nothing", async () => {
    const mh = await bootOld()
    const before = [await mh.disk.count("message"), await mh.disk.count("chat"), await mh.disk.count("dialog")]
    ask(mh, " umbrella ")
    await mh.until(() => done(mh, 5), "answer")
    expect(hitsOf(mh)).toEqual([
      expect.objectContaining({ chatId: "10", messageId: "2", chatTitle: "Design", fromId: "1", senderName: "You", snippet: "Which Umbrella?", snippetRanges: [[6, 14]] }),
      expect.objectContaining({ chatId: "10", messageId: "1", chatTitle: "Design", senderName: "Ada", snippetRanges: [[4, 12]] }),
      { chatId: "20", messageId: "1", chatTitle: "Old plans", fromId: "2", senderName: "Ada", date: 5, snippet: "An umbrella, again", snippetRanges: [[3, 11]] },
    ])
    await mh.synced()
    expect([await mh.disk.count("message"), await mh.disk.count("chat"), await mh.disk.count("dialog")]).toEqual(before)
  })

  it("asks once in a session for the name of a chat that is not on this device, and for at most 8 in a search", async () => {
    const mh = await bootOld()
    ask(mh, "umbrella")
    await mh.until(() => done(mh, 5), "answer")
    const named = count(mh, Method.GET_CHAT)
    ask(mh, "again")
    await mh.until(() => done(mh, 5) && hitsOf(mh).length === 1, "second answer")
    expect(hitsOf(mh)[0]!.chatTitle).toBe("Old plans")
    expect(count(mh, Method.GET_CHAT)).toBe(named)

    for (let id = 30n; id < 40n; id += 1n) mh.model.addChat({ id, title: `Plan ${id}`, participants: [2n] })
    pages(mh, [{ hits: Array.from({ length: 10 }, (_, at) => wireHit(30n + BigInt(at), 1n)) }])
    ask(mh, "umbrella")
    await mh.until(() => done(mh, 5) && hitsOf(mh).length === 10, "ten chats")
    expect(count(mh, Method.GET_CHAT)).toBe(named + 8)
    expect(hitsOf(mh).map((hit) => hit.chatTitle)).toEqual([...Array.from({ length: 8 }, (_, at) => `Plan ${30 + at}`), "Chat", "Chat"])
  })

  it("does not wait for a slow name, which is there the next time", async () => {
    const mh = await bootOld()
    mh.endpoint.takes = (input) => (input.oneofKind === "getChat" ? 5_000 : 0)
    ask(mh, "again")
    await mh.until(() => done(mh, 5), "answer", 3_000)
    expect(hitsOf(mh).map((hit) => hit.chatTitle)).toEqual(["Chat"])
    await mh.time.advance(6_000)
    ask(mh, "umbrella again")
    await mh.until(() => done(mh, 5), "second answer", 1_000)
    expect(hitsOf(mh).map((hit) => hit.chatTitle)).toEqual(["Old plans"])
  })

  it("asks for a name once however often the search changes meanwhile, and another tab's search has it too", async () => {
    const mh = await bootOld()
    for (let id = 30n; id < 50n; id += 1n) mh.model.addChat({ id, title: `Plan ${id}`, participants: [2n] })
    const found = (from: bigint) => Array.from({ length: 8 }, (_, at) => wireHit(from + BigInt(at), 1n))
    pages(mh, [{ hits: found(30n) }])
    mh.endpoint.takes = (input) => (input.oneofKind === "getChat" ? 400 : 0)
    const before = count(mh, Method.GET_CHAT)
    ask(mh, "umbrella", 6)
    for (const query of ["umb", "umbre", "umbrel", "umbrella"]) {
      ask(mh, query)
      await mh.time.advance(90)
    }
    mh.ui.post({ kind: "unsubscribe", sub: 5 })
    await mh.until(() => done(mh, 6), "the other tab", 1_000)
    expect(hitsOf(mh, 6).map((hit) => hit.chatTitle)).toEqual(Array.from({ length: 8 }, (_, at) => `Plan ${30 + at}`))
    expect(count(mh, Method.GET_CHAT)).toBe(before + 8)

    // Never more than 8 at a time, so that messages have room.
    let asked = 0
    mh.endpoint.takes = (input) => (input.oneofKind === "getChat" ? ((asked += 1), 600_000) : 0)
    for (const from of [38n, 42n]) {
      pages(mh, [{ hits: found(from) }])
      ask(mh, `umbrella ${from}`)
      await mh.time.advance(100)
    }
    expect(asked).toBe(8)
  })

  it("names a direct chat after the person, without a sender", async () => {
    const mh = await bootOld()
    const hit = wireHit(50n, 4n)
    hit.peer = { type: { oneofKind: "user", user: { userId: 3n } } }
    hit.fromUserId = 3n
    pages(mh, [{ hits: [hit] }])
    const named = count(mh, Method.GET_CHAT)
    ask(mh, "umbrella")
    await mh.until(() => done(mh, 5), "answer")
    expect(hitsOf(mh)).toEqual([
      { chatId: "50", messageId: "4", chatTitle: "Bea", peerUserId: "3", fromId: "3", date: 104, snippet: "umbrella", snippetRanges: [[0, 8]] },
    ])
    expect(count(mh, Method.GET_CHAT)).toBe(named)
  })

  it("follows the pages, empty ones too, until there are 20 hits, and cuts none", async () => {
    const mh = await bootOld()
    const some = (from: number, length: number) => Array.from({ length }, (_, at) => wireHit(10n, BigInt(from + at)))
    const inputs = pages(mh, [{ hits: [], nextCursor: "a" }, { hits: some(1, 12), nextCursor: "b" }, { hits: some(13, 12), nextCursor: "c" }])
    ask(mh, "umbrella")
    await mh.until(() => done(mh, 5), "answer")
    expect(hitsOf(mh)).toHaveLength(24)
    expect(inputs.map(({ cursor, limit, includeArchived }) => [cursor, limit, includeArchived])).toEqual([
      [undefined, 20, true],
      ["a", 20, true],
      ["b", 20, true],
    ])
  })

  it("answers with the pages it has when a later one fails", async () => {
    const mh = await bootOld()
    pages(mh, [{ hits: [wireHit(10n, 1n)], nextCursor: "a" }])
    mh.fail = (input) =>
      input.oneofKind === "searchMessagesGlobal" && input.searchMessagesGlobal.cursor ? RpcError_Code.INTERNAL_ERROR : undefined
    ask(mh, "umbrella")
    await mh.until(() => done(mh, 5), "answer")
    expect(hitsOf(mh)).toHaveLength(1)
  })

  it("fails when the server refuses it, and when it does not answer in 30 seconds", async () => {
    const mh = await bootOld()
    mh.model.globalSearch = false
    ask(mh, "umbrella")
    await mh.until(() => done(mh, 5), "refused")
    expect(answer(mh, 5)).toEqual({ kind: "remoteSearch", status: "failed", reason: "server" })
    expect(mh.ui.core(1)?.phase).toBe("ready")

    mh.endpoint.takes = (input) => (input.oneofKind === "searchMessagesGlobal" ? 600_000 : 0)
    ask(mh, "kitchen")
    await mh.time.advance(29_000)
    expect(answer(mh, 5)?.status).toBe("pending")
    await mh.time.advance(2_000)
    expect(answer(mh, 5)).toEqual({ kind: "remoteSearch", status: "failed", reason: "server" })
  })

  it("asks nothing for one letter", async () => {
    const mh = await bootOld()
    ask(mh, "u")
    await mh.until(() => done(mh, 5), "answer")
    expect(answer(mh, 5)).toEqual({ kind: "remoteSearch", status: "failed", reason: "invalid" })
    expect(count(mh, Method.SEARCH_MESSAGES_GLOBAL)).toBe(0)
  })

  it("fails as offline at once when the connection ends, and is not sent again after it", async () => {
    const mh = await bootOld()
    mh.endpoint.takes = (input) => (input.oneofKind === "searchMessagesGlobal" || input.oneofKind === "searchUsers" ? 5_000 : 0)
    ask(mh, "umbrella")
    mh.ui.subscribeTo(6, { kind: "searchUsers", request: { query: "ada" } })
    await mh.time.advance(500)
    expect(answer(mh, 5)?.status).toBe("pending")
    const sent = mh.endpoint.takes
    const again: string[] = []
    mh.endpoint.takes = (input) => {
      if (input.oneofKind === "searchMessagesGlobal" || input.oneofKind === "searchUsers") again.push(input.oneofKind)
      return sent(input)
    }
    void mh.transport.disconnect("blip")
    await mh.until(() => done(mh, 5) && done(mh, 6), "offline", 1_000)
    expect(answer(mh, 5)).toEqual({ kind: "remoteSearch", status: "failed", reason: "offline" })
    expect(answer(mh, 6)).toEqual({ kind: "remoteSearch", status: "failed", reason: "offline" })
    await mh.until(() => mh.ui.core(1)?.connection === "connected", "connected")
    await mh.time.advance(10_000)
    expect(again).toEqual([])
    expect(answer(mh, 5)?.status).toBe("failed")
  })

  it("a replaced or closed search never delivers, asks for no more pages or names, and is not sent again", async () => {
    const mh = await bootOld()
    const inputs = pages(mh, [{ hits: [wireHit(20n, 1n)], nextCursor: "a" }, { hits: [wireHit(20n, 1n)] }])
    mh.endpoint.takes = (input) => (input.oneofKind === "searchMessagesGlobal" ? 1_000 : 0)
    const named = count(mh, Method.GET_CHAT)
    const seen = mh.ui.patches.length
    ask(mh, "first")
    await mh.time.advance(500)
    mh.ui.post({ kind: "unsubscribe", sub: 5 })
    await mh.time.advance(5_000)
    expect(inputs.map(({ query }) => query)).toEqual(["first"])
    expect(count(mh, Method.GET_CHAT)).toBe(named)
    ask(mh, "second")
    await mh.time.advance(100)
    ask(mh, "third")
    void mh.transport.disconnect("blip")
    await mh.until(() => mh.ui.core(1)?.connection === "connected", "connected")
    await mh.time.advance(10_000)
    expect(inputs.filter(({ query }) => query === "second").length).toBeLessThanOrEqual(1)
    const delivered = mh.ui.patches
      .slice(seen)
      .flatMap((patch: Patch) => patch.resources)
      .filter((change) => change.value.kind === "remoteSearch" && change.value.status === "done")
    expect(delivered).toEqual([])
  })

  it("leaves room for messages however many searches were given up", async () => {
    const mh = await bootOld()
    mh.endpoint.takes = (input) => (input.oneofKind === "searchMessagesGlobal" ? 600_000 : 0)
    for (let at = 0; at < 40; at += 1) {
      ask(mh, `umbrella ${at}`)
      await mh.time.advance(20)
    }
    mh.ui.post({ kind: "intent", tx: "send", intent: { kind: "sendText", chatId: chat, clientKey: newClientKey(), text: "still going out" } })
    await mh.until(() => [...mh.model.chats.get(10n)!.messages.values()].some(({ text }) => text === "still going out"), "sent", 2_000)
  })
})
