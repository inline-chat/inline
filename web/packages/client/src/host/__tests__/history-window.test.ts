import { ServerProtocolMessage, type ClientMessage } from "@inline-chat/protocol/core"
import { rowKey, type Command, type MessageRow } from "@inline/core-protocol"
import { chatId, dialogId, messageId, userId } from "@inline/ids"
import { afterEach, describe, expect, it } from "vitest"
import { certifiedRangeAt, coverageModelRanges, HISTORY_TOP, normalizeRanges } from "../../database/history-coverage"
import { DbObjectKind, messageKey, type DbModel } from "../../database/models"
import { SeededRandom } from "../../testing/rng"
import { CoreHost } from "../core-host"
import { FakeDisk, me, newMessageUpdate, ScriptedTransport, TestContext } from "./fixtures"

const thread = chatId(600)
const peer = userId(8)

const row = (id: number): DbModel => ({
  kind: DbObjectKind.Message,
  id: messageKey(thread, messageId(id)),
  messageId: messageId(id),
  chatId: thread,
  fromId: peer,
  message: `m${id}`,
  date: 1_000 + id,
})

const wire = (id: number) => ({
  id: BigInt(id),
  chatId: 600n,
  fromId: 8n,
  out: false,
  message: `m${id}`,
  date: BigInt(1_000 + id),
})

const ids = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i)

/**
 * Rows 1..79 and 86..100 are stored; 80..85 exist on the server but not on
 * the device. Coverage certifies [1, 79] and [86, top], so 80..85 is a hole.
 */
const seed = (): DbModel[] => [
  { kind: DbObjectKind.User, id: me, firstName: "Mo" },
  { kind: DbObjectKind.User, id: peer, firstName: "Dena" },
  { kind: DbObjectKind.Chat, id: thread, title: "Design", lastMsgId: messageId(100), date: 1_100 },
  {
    kind: DbObjectKind.Dialog,
    id: dialogId(-600),
    chatId: thread,
    peerThreadId: thread,
    open: true,
    order: "a",
    readMaxId: messageId(100),
  },
  {
    kind: DbObjectKind.HistoryCoverage,
    id: thread,
    ranges: coverageModelRanges([
      [1n, 79n],
      [86n, HISTORY_TOP],
    ]),
  },
  ...ids(1, 79).map(row),
  ...ids(86, 100).map(row),
]

const hosts: CoreHost[] = []

afterEach(async () => {
  await Promise.all(hosts.splice(0).map((host) => host.shutdown()))
})

const start = async (pageSize = 20, backoffDelayMs?: () => number, rows = seed(), anchor: "latest" | "unread" | { around: ReturnType<typeof messageId> } = "latest", realtime: { queryTimeoutMs?: number } = {}) => {
  const disk = new FakeDisk()
  await disk.seed(rows)
  const transport = new ScriptedTransport()
  const host = new CoreHost({
    sessionCatalog: false,
    pageSize,
    buildId: "2026-11-17T00:00:00Z-test",
    openStorage: () => disk.storage(),
    createTransport: () => transport,
    realtime: { sync: false, ...(backoffDelayMs ? { connection: { backoffDelayMs } } : {}), ...realtime },
    now: () => 1_000_000,
  })
  hosts.push(host)
  const ui = new TestContext(host.openContext())
  ui.post({ kind: "session", action: "start", session: { userId: me, token: "token" } })
  ui.subscribeTo(1, { kind: "core" })
  await ui.until(() => ui.core(1)?.phase === "ready", "ready")
  await transport.open()
  await ui.until(() => ui.core(1)?.connection === "connected", "connected")
  ui.subscribeTo(2, { kind: "chatWindow", chatId: thread, anchor })
  return { host, transport, ui }
}

const texts = (ui: TestContext, sub: number) =>
  ui.rows(sub).flatMap((value) => (value.kind === "message" ? [(value as MessageRow).text] : []))

const historyRequest = (where: (input: { beforeId?: bigint; afterId?: bigint }) => boolean) =>
  (message: ClientMessage) =>
    message.body.oneofKind === "rpcCall" &&
    message.body.rpcCall.input.oneofKind === "getChatHistory" &&
    where(message.body.rpcCall.input.getChatHistory)

describe("invariant 5: chat windows follow certified history", () => {
  it("invariant 5: takes its edges from coverage and never stitches a page across a hole", async () => {
    const { host, transport, ui } = await start()

    // The latest local page stops at the hole: 86..100, not 75..79 + 86..100.
    await ui.until(() => ui.list(2).length === 15, "latest certified run")
    expect(texts(ui, 2).at(0)).toBe("m86")
    expect(ui.window(2)).toMatchObject({ hasOlder: true, atLatest: true, hasNewer: false })
    expect((ui.window(2) as { certifiedThrough?: string }).certifiedThrough).toBe("100")

    // Paging older crosses the hole, so it goes to the server, not to 60..79.
    ui.post({ kind: "ensure", sub: 2, range: "older" })
    const older = await transport.rpc("getChatHistory", historyRequest((input) => input.beforeId === 86n))
    await transport.reply(older, {
      oneofKind: "getChatHistory",
      getChatHistory: { messages: ids(66, 85).reverse().map(wire) },
    } as never)
    await ui.until(() => ui.list(2).length === 35, "server page across the hole")
    expect(texts(ui, 2).slice(0, 2)).toEqual(["m66", "m67"])

    // Below 66 everything is certified now: the next page is local.
    const sent = transport.sent.length
    ui.post({ kind: "ensure", sub: 2, range: "older" })
    await ui.until(() => ui.list(2).length === 55, "local certified page")
    await host.idle()
    expect(texts(ui, 2).at(0)).toBe("m46")
    expect(
      transport.sent
        .slice(sent)
        .filter(historyRequest((input) => input.beforeId != null)),
    ).toEqual([])
    expect(ui.window(2)).toMatchObject({ hasOlder: true })
  })

  it("trims the window's rows without touching coverage, and treats a repeated ensure as one", async () => {
    const { host, transport, ui } = await start()
    await ui.until(() => ui.list(2).length === 15, "latest certified run")

    // Two identical requests while the first is in flight: one RPC.
    ui.post({ kind: "ensure", sub: 2, range: "older" })
    ui.post({ kind: "ensure", sub: 2, range: "older" })
    const older = await transport.rpc("getChatHistory", historyRequest((input) => input.beforeId === 86n))
    await transport.reply(older, {
      oneofKind: "getChatHistory",
      getChatHistory: { messages: ids(66, 85).reverse().map(wire) },
    } as never)
    await ui.until(() => ui.list(2).length === 35, "one page")
    await host.idle()
    expect(transport.sent.filter(historyRequest((input) => input.beforeId === 86n))).toHaveLength(1)
    // An anchor already in the window loads nothing.
    const sent = transport.sent.length
    ui.post({ kind: "ensure", sub: 2, range: { around: messageId(90) } })
    await host.idle()
    expect(transport.sent.length).toBe(sent)

    // Trim to 80..100: rows leave the window, history stays certified.
    ui.post({ kind: "trimWindow", sub: 2, keep: { from: messageId(80), to: messageId(100) } } as unknown as Command)
    await ui.until(() => ui.list(2).length === 21, "trimmed")
    expect(texts(ui, 2).at(0)).toBe("m80")
    expect(ui.window(2)).toMatchObject({ hasOlder: true, atLatest: true })

    // Paging back is local now (the trimmed rows are certified and stored).
    ui.post({ kind: "ensure", sub: 2, range: "older" })
    await ui.until(() => ui.list(2).length === 41, "local page after trim")
    await host.idle()
    expect(texts(ui, 2).at(0)).toBe("m60")
    expect(transport.sent.filter(historyRequest((input) => input.beforeId != null))).toHaveLength(1)
  })

  it("cuts only the list that trims, when another window shows the same chat", async () => {
    const { host, transport, ui } = await start()
    const other = new TestContext(host.openContext())
    other.subscribeTo(2, { kind: "chatWindow", chatId: thread, anchor: "latest" })
    await ui.until(() => ui.list(2).length === 15 && other.list(2).length === 15, "latest certified run in both")

    ui.post({ kind: "trimWindow", sub: 2, keep: { to: messageId(90) } } as Command)
    await ui.until(() => ui.list(2).length !== 15, "trimmed")
    await transport.emitMessage(
      ServerProtocolMessage.create({
        id: 9_001n,
        body: {
          oneofKind: "message",
          message: { payload: { oneofKind: "update", update: { updates: [newMessageUpdate({ ...wire(101), date: 1_101n } as never)] } } },
        },
      }),
    )
    await other.until(() => other.list(2).length === 16, "a new message")
    expect(texts(other, 2)).toEqual(ids(86, 101).map((id) => `m${id}`))
    expect(other.window(2)).toMatchObject({ hasNewer: false, atLatest: true })
    expect(texts(ui, 2)).toEqual(ids(86, 90).map((id) => `m${id}`))
    expect(ui.window(2)).toMatchObject({ hasNewer: true, atLatest: false })

    // Its older end goes too. A range with nothing of the last one replaces it.
    ui.post({ kind: "trimWindow", sub: 2, keep: { from: messageId(88) } } as Command)
    await ui.until(() => ui.list(2).length === 3, "trimmed again")
    expect(texts(ui, 2)).toEqual(["m88", "m89", "m90"])
    expect(ui.window(2)).toMatchObject({ hasOlder: true, hasNewer: true })
    ui.post({ kind: "trimWindow", sub: 2, keep: { from: messageId(100) } } as Command)
    await ui.until(() => ui.list(2).length === 2, "the newest")
    expect(texts(ui, 2)).toEqual(["m100", "m101"])
    // And one with nothing of the window's cuts nothing.
    ui.post({ kind: "trimWindow", sub: 2, keep: { from: messageId(200) } } as Command)
    await ui.until(() => ui.list(2).length !== 2, "all of it")
    expect(texts(ui, 2)).toEqual(texts(other, 2))

    ui.post({ kind: "trimWindow", sub: 2, keep: { to: messageId(95) } } as Command)
    await ui.until(() => ui.window(2)?.atLatest === false, "trimmed once more")
    ui.post({ kind: "ensure", sub: 2, range: "latest" })
    await ui.until(() => ui.window(2)?.atLatest === true, "latest")
    expect(texts(ui, 2)).toEqual(texts(other, 2))
  })

  it("keeps its rows when told to keep others it has let go of", async () => {
    const { host, transport, ui } = await start()
    await ui.until(() => ui.list(2).length === 15, "latest certified run")
    ui.post({ kind: "ensure", sub: 2, range: "older" })
    const older = await transport.rpc("getChatHistory", historyRequest((input) => input.beforeId === 86n))
    await transport.reply(older, {
      oneofKind: "getChatHistory",
      getChatHistory: { messages: ids(66, 85).reverse().map(wire) },
    } as never)
    await ui.until(() => ui.list(2).length === 35, "one page")

    // Sent one after the other, the second before the first one's patch: the reader jumped to the newest messages.
    ui.post({ kind: "trimWindow", sub: 2, keep: { to: messageId(80) } } as Command)
    ui.post({ kind: "trimWindow", sub: 2, keep: { from: messageId(95) } } as Command)
    await ui.until(() => ui.list(2).length !== 35, "trimmed")
    await host.idle()
    expect(texts(ui, 2)).toEqual(ids(66, 80).map((id) => `m${id}`))
    expect(ui.window(2)).toMatchObject({ hasNewer: true, atLatest: false })

    ui.post({ kind: "ensure", sub: 2, range: "latest" })
    await ui.until(() => texts(ui, 2).at(-1) === "m100", "latest")
    expect(ui.window(2)).toMatchObject({ atLatest: true })
  })

  it("invariant 5: an older page joins the window's certified run, so rows already shown below it are re-proven (sparse IDs)", async () => {
    // Messages 1..114 and two newer ones with much larger IDs. The replica
    // holds 65..114 and the two newest, with no coverage.
    const sparse = (id: number): DbModel =>
      ({ ...(row(id) as Extract<DbModel, { kind: DbObjectKind.Message }>), date: id >= 1_000 ? 5_000 + id : 1_000 + id })
    const disk = new FakeDisk()
    await disk.seed([
      ...seed().filter((object) => object.kind !== DbObjectKind.Message && object.kind !== DbObjectKind.HistoryCoverage),
      ...ids(65, 114).map(sparse),
      sparse(1_000),
      sparse(1_001),
    ].map((object) =>
      object.kind === DbObjectKind.Chat ? { ...object, lastMsgId: messageId(1_001) } : object,
    ))
    const transport = new ScriptedTransport()
    const host = new CoreHost({
    sessionCatalog: false,
      pageSize: 50,
      buildId: "2026-11-17T00:00:00Z-test",
      openStorage: () => disk.storage(),
      createTransport: () => transport,
      realtime: { sync: false },
      now: () => 1_000_000,
    })
    hosts.push(host)
    const ui = new TestContext(host.openContext())
    ui.post({ kind: "session", action: "start", session: { userId: me, token: "token" } })
    ui.subscribeTo(1, { kind: "core" })
    await ui.until(() => ui.core(1)?.phase === "ready", "ready")

    // Offline: the first frame and an older page come from local rows.
    ui.subscribeTo(2, { kind: "chatWindow", chatId: thread, anchor: "latest" })
    await ui.until(() => ui.list(2).length === 50, "local latest")
    ui.post({ kind: "ensure", sub: 2, range: "older" })
    await ui.until(() => ui.list(2).length === 52, "local older")

    // Online: the latest refresh queued while offline certifies [67, top].
    await transport.open()
    const wireSparse = (id: number) => ({ ...wire(id), date: BigInt(id >= 1_000 ? 5_000 + id : 1_000 + id) })
    const latest = await transport.rpc("getChatHistory", historyRequest((input) => input.beforeId == null && input.afterId == null))
    await transport.reply(latest, {
      oneofKind: "getChatHistory",
      getChatHistory: { messages: [1_001, 1_000, ...ids(67, 114).reverse()].map(wireSparse) },
    } as never)
    // The refresh changes nothing visible (its window intent is stale), so
    // wait for its coverage to commit before paging.
    const coverage = () =>
      (host as unknown as { account: { db: { historyCoverage(id: string): unknown[] } } }).account.db.historyCoverage(thread)
    for (let turn = 0; turn < 200 && coverage().length === 0; turn += 1) {
      await new Promise<void>((resolve) => setImmediate(resolve))
    }
    expect(coverage()).toEqual([[67n, HISTORY_TOP]])

    // Paging older must start below the certified run (67), not below the
    // uncertified rows 65 and 66, or 65..66 would stay a hole forever.
    ui.post({ kind: "ensure", sub: 2, range: "older" })
    const older = await transport.rpc("getChatHistory", historyRequest((input) => input.beforeId != null))
    if (older.body.oneofKind !== "rpcCall" || older.body.rpcCall.input.oneofKind !== "getChatHistory") {
      throw new Error("expected getChatHistory")
    }
    const before = Number(older.body.rpcCall.input.getChatHistory.beforeId)
    await transport.reply(older, {
      oneofKind: "getChatHistory",
      getChatHistory: { messages: ids(before - 50, before - 1).reverse().map(wireSparse) },
    } as never)
    await ui.until(() => ui.list(2).length >= 100, "server older page")
    await host.idle()
    const shown = texts(ui, 2)
    expect(shown.at(-1)).toBe("m1001")
    expect((ui.window(2) as { certifiedThrough?: string }).certifiedThrough).toBe("1001")
  })

  it("invariant 5: a reconnect keeps a window paged back, and a new message joins its certified range", async () => {
    const { host, transport, ui } = await start(20, () => 0)
    await ui.until(() => ui.list(2).length === 15, "latest certified run")
    const latest = await transport.rpc("getChatHistory", historyRequest((input) => input.beforeId == null && input.afterId == null))
    await transport.reply(latest, {
      oneofKind: "getChatHistory",
      getChatHistory: { messages: ids(81, 100).reverse().map(wire) },
    } as never)
    await ui.until(() => ui.list(2).length === 20, "server latest")

    // Page older twice: once across the hole from the server, once locally.
    ui.post({ kind: "ensure", sub: 2, range: "older" })
    const older = await transport.rpc("getChatHistory", historyRequest((input) => input.beforeId === 81n))
    await transport.reply(older, {
      oneofKind: "getChatHistory",
      getChatHistory: { messages: ids(61, 80).reverse().map(wire) },
    } as never)
    await ui.until(() => ui.list(2).length === 40, "first older page")
    ui.post({ kind: "ensure", sub: 2, range: "older" })
    await ui.until(() => ui.list(2).length === 60, "second older page")
    await host.idle()
    const before = texts(ui, 2)

    // Drop the connection, come back, and receive one new message.
    await transport.disconnect()
    await ui.until(() => ui.core(1)?.connection !== "connected", "offline")
    await transport.open()
    await ui.until(() => ui.core(1)?.connection === "connected", "online again")
    await transport.emitMessage(
      ServerProtocolMessage.create({
        id: 9_000n,
        body: {
          oneofKind: "message",
          message: {
            payload: {
              oneofKind: "update",
              update: { updates: [newMessageUpdate({ ...wire(101), date: 1_101n } as never)] },
            },
          },
        },
      } as never),
    )
    await ui.until(() => texts(ui, 2).at(-1) === "m101", "new message")
    await host.idle()

    expect(texts(ui, 2)).toEqual([...before, "m101"])
    expect(ui.window(2)).toMatchObject({ atLatest: true, hasNewer: false, hasOlder: true })
    expect((ui.window(2) as { certifiedThrough?: string }).certifiedThrough).toBe("101")
  })

  it("reads the pinned messages back after the window evicts them, so the pinned bar always has its text", async () => {
    const disk = new FakeDisk()
    await disk.seed(
      seed().map((value) =>
        value.kind === DbObjectKind.Chat ? { ...value, pinnedMessageIds: [messageId(5), messageId(9)] } : value,
      ),
    )
    const host = new CoreHost({
      sessionCatalog: false,
      pageSize: 20,
      buildId: "2026-11-17T00:00:00Z-test",
      openStorage: () => disk.storage(),
      createTransport: () => new ScriptedTransport(),
      realtime: { sync: false },
      now: () => 1_000_000,
    })
    hosts.push(host)
    const ui = new TestContext(host.openContext())
    ui.post({ kind: "session", action: "start", session: { userId: me, token: "token" } })
    ui.subscribeTo(1, { kind: "core" })
    await ui.until(() => ui.core(1)?.phase === "ready", "ready")
    ui.subscribeTo(2, { kind: "chatWindow", chatId: thread, anchor: "latest" })
    ui.subscribeTo(3, { kind: "chat", chatId: thread })
    // The pinned bar goes through the pins, so the messages of all of them travel as rows beside the chat's.
    const pinnedShown = () =>
      [5, 9].every((id) => (ui.state.rows.get(rowKey("message", messageKey(thread, messageId(id)))) as MessageRow | undefined)?.text === `m${id}`)
    await ui.until(pinnedShown, "pinned read")

    // The window's resident rows are reconciled (a trim): they are not in it, so they leave memory.
    const account = (host as unknown as { account: { db: { reconcileResidentMessageWindow(id: typeof thread): void } } }).account
    account.db.reconcileResidentMessageWindow(thread)
    await host.idle()
    await ui.until(pinnedShown, "pinned read again")
  })

  it("says a first page was refused instead of looking empty, and loads it when asked again or reconnected", async () => {
    const empty = () => seed().filter((object) => object.kind !== DbObjectKind.Message && object.kind !== DbObjectKind.HistoryCoverage)
    const { transport, ui } = await start(20, () => 0, empty())
    const latest = historyRequest((input) => input.beforeId == null && input.afterId == null)
    await ui.until(() => ui.window(2)?.loading === "initial", "loading")
    expect(ui.window(2)?.failed).toBeUndefined()
    await transport.fail(await transport.rpc("getChatHistory", latest))
    await ui.until(() => ui.window(2)?.failed === true, "refused")
    expect(ui.window(2)?.loading).toBe("none")

    // Try Again: the window is at the chat's end already, and asks all the same.
    let sent = transport.sent.length
    ui.post({ kind: "ensure", sub: 2, range: "latest" })
    await ui.until(() => ui.window(2)?.loading === "initial", "asking again")
    expect(ui.window(2)?.failed).toBeUndefined()
    await ui.until(() => transport.sent.slice(sent).some(latest), "asked again")
    await transport.fail(transport.sent.slice(sent).find(latest)!)
    await ui.until(() => ui.window(2)?.failed === true, "refused again")

    // A new connection asks by itself.
    sent = transport.sent.length
    await transport.disconnect()
    await ui.until(() => ui.core(1)?.connection !== "connected", "offline")
    await transport.open()
    await ui.until(() => transport.sent.slice(sent).some(latest), "asked on the new connection")
    await transport.reply(transport.sent.slice(sent).find(latest)!, {
      oneofKind: "getChatHistory",
      getChatHistory: { messages: ids(90, 100).reverse().map(wire) },
    } as never)
    await ui.until(() => ui.list(2).length === 11, "loaded")
    await ui.until(() => ui.window(2)?.loading === "none", "settled")
    expect(ui.window(2)).toMatchObject({ atLatest: true })
    expect(ui.window(2)?.failed).toBeUndefined()
  })

  it("says a first page was never answered instead of waiting forever, and still takes the answer when it comes", async () => {
    const empty = () => seed().filter((object) => object.kind !== DbObjectKind.Message && object.kind !== DbObjectKind.HistoryCoverage)
    const { transport, ui } = await start(20, () => 0, empty(), "latest", { queryTimeoutMs: 60 })
    const latest = historyRequest((input) => input.beforeId == null && input.afterId == null)
    const request = await transport.rpc("getChatHistory", latest)
    await ui.until(() => ui.window(2)?.loading === "initial", "loading")
    const deadline = Date.now() + 5_000
    while (ui.window(2)?.failed !== true && Date.now() < deadline) await new Promise<void>((resolve) => setTimeout(resolve, 5))
    expect(ui.window(2)).toMatchObject({ failed: true, loading: "none" })
    await transport.reply(request, {
      oneofKind: "getChatHistory",
      getChatHistory: { messages: ids(90, 100).reverse().map(wire) },
    } as never)
    await ui.until(() => ui.list(2).length === 11, "the late answer")
    expect(ui.window(2)?.failed).toBeUndefined()
    expect(ui.window(2)).toMatchObject({ atLatest: true })
  })

  it("says an older page never came while the chat has rows, and loads it when asked again or reconnected", async () => {
    // Only the newest message is stored, as after a chat list: the rest must come from the server.
    const one = seed().filter(
      (object) => object.kind !== DbObjectKind.HistoryCoverage && (object.kind !== DbObjectKind.Message || object.messageId === messageId(100)),
    )
    const { host, transport, ui } = await start(20, () => 0, one)
    const older = historyRequest((input) => input.beforeId != null)
    await ui.until(() => ui.list(2).length === 1, "the stored row")
    let sent = transport.sent.length
    const request = async () => {
      for (let turn = 0; turn < 500 && !transport.sent.slice(sent).some(older); turn += 1) {
        await new Promise<void>((resolve) => setImmediate(resolve))
      }
      return transport.sent.slice(sent).find(older)!
    }
    const ask = async () => {
      sent = transport.sent.length
      ui.post({ kind: "ensure", sub: 2, range: "older" })
      const message = await request()
      await ui.until(() => ui.window(2)?.loading === "older", "loading")
      expect(ui.window(2)?.failedEdge).toBeUndefined()
      return message
    }
    await transport.fail(await ask())
    await ui.until(() => ui.window(2)?.failedEdge === "older", "refused")
    expect(ui.window(2)).toMatchObject({ hasOlder: true, loading: "none" })
    expect(ui.window(2)?.failed).toBeUndefined()

    // Try Again, and the answer is lost again.
    await host.idle()
    await transport.fail(await ask())
    await ui.until(() => ui.window(2)?.failedEdge === "older", "refused again")

    // A new connection asks by itself, for that end only.
    sent = transport.sent.length
    await transport.disconnect()
    await ui.until(() => ui.core(1)?.connection !== "connected", "offline")
    await transport.open()
    await transport.reply(await request(), {
      oneofKind: "getChatHistory",
      getChatHistory: { messages: ids(80, 99).reverse().map(wire) },
    } as never)
    await ui.until(() => ui.list(2).length === 21 && ui.window(2)?.loading === "none", "loaded")
    expect(ui.window(2)?.failedEdge).toBeUndefined()
    // Asked once: not put back with what the old connection left unanswered.
    expect(transport.sent.slice(sent).filter(older)).toHaveLength(1)
  })

  const reconnect = async (transport: ScriptedTransport, ui: TestContext) => {
    const sent = transport.sent.length
    await transport.disconnect()
    await ui.until(() => ui.core(1)?.connection !== "connected", "offline")
    await transport.open()
    await ui.until(() => ui.core(1)?.connection === "connected", "connected again")
    return sent
  }
  const timesOut = async (there: () => boolean) => {
    const deadline = Date.now() + 5_000
    while (!there() && Date.now() < deadline) await new Promise<void>((resolve) => setTimeout(resolve, 5))
    expect(there()).toBe(true)
  }
  const page = (from: number, to: number) =>
    ({ oneofKind: "getChatHistory", getChatHistory: { messages: ids(from, to).reverse().map(wire) } }) as never

  it("asks once more on a new connection for an older page that was never answered, not once per try", async () => {
    const { host, transport, ui } = await start(20, () => 0, undefined, "latest", { queryTimeoutMs: 60 })
    const older = historyRequest((input) => input.beforeId != null)
    await ui.until(() => ui.list(2).length > 0, "rows")
    await transport.reply(await transport.rpc("getChatHistory", historyRequest((input) => input.beforeId == null)), page(81, 100))
    await ui.until(() => ui.window(2)?.loading === "none", "loaded")
    ui.post({ kind: "ensure", sub: 2, range: "older" })
    await transport.rpc("getChatHistory", older)
    await timesOut(() => ui.window(2)?.failedEdge === "older")
    await host.idle()
    const sent = await reconnect(transport, ui)
    await ui.until(() => transport.sent.slice(sent).some(older), "asked again")
    for (let turn = 0; turn < 50; turn += 1) await new Promise<void>((resolve) => setImmediate(resolve))
    expect(transport.sent.slice(sent).filter(older)).toHaveLength(1)
  })

  // Rows paged in from the disk while offline are shown before the server has proved them. A reader at that end has
  // nothing left to scroll, so nobody asks a second time.
  for (const { range, anchor, first, stored, proves, brings, end } of [
    { range: "older", anchor: "latest", first: [81, 100], stored: [61, 80], proves: [61, 80], brings: [41, 60], end: "m41" },
    { range: "newer", anchor: { around: messageId(50) }, first: [40, 60], stored: [61, 80], proves: [61, 80], brings: [81, 100], end: "m100" },
  ] as const) {
    it(`one request for ${range} messages goes on past a page that only proved the rows already shown`, async () => {
      const rows = [...seed().filter(({ kind }) => kind !== DbObjectKind.Message && kind !== DbObjectKind.HistoryCoverage), ...ids(1, 100).map(row)]
      const { transport, ui } = await start(20, () => 0, rows, anchor)
      const paged = historyRequest((input) => input.beforeId != null || input.afterId != null)
      await ui.until(() => ui.list(2).length >= 20, "rows from the disk")
      await transport.reply(await transport.rpc("getChatHistory", (message) => !paged(message)), page(first[0], first[1]))
      await ui.until(() => ui.window(2)?.certifiedThrough !== undefined && ui.window(2)?.loading === "none", "proved")
      const shown = ui.list(2).length
      await transport.disconnect()
      await ui.until(() => ui.core(1)?.connection !== "connected", "offline")
      ui.post({ kind: "ensure", sub: 2, range })
      await ui.until(() => ui.list(2).length === shown + 20, `${stored.join("-")} from the disk`)
      const sent = await reconnect(transport, ui)
      const requests = () => transport.sent.slice(sent).filter(paged)

      const loading: (string | undefined)[] = []
      const stop = ui.observe(() => loading.push(ui.window(2)?.loading))
      ui.post({ kind: "ensure", sub: 2, range })
      await ui.until(() => requests().length === 1, "the page that proves")
      await transport.reply(requests()[0]!, page(proves[0], proves[1]))
      await ui.until(() => requests().length === 2, "the page that was asked for")
      await transport.reply(requests()[1]!, page(brings[0], brings[1]))
      await ui.until(() => ui.list(2).length === shown + 40 && ui.window(2)?.loading === "none", "there")
      stop()
      expect(texts(ui, 2).at(range === "older" ? 0 : -1)).toBe(end)
      // One load from start to end: it never looks finished in between.
      expect(loading.join(" ").trim()).toMatch(new RegExp(`^(none )*(${range} )+none( none)*$`))
    })
  }

  it("answers a request for older messages made on the first frame, before the window was open", async () => {
    const disk = new FakeDisk()
    await disk.seed(seed())
    const transport = new ScriptedTransport()
    const host = new CoreHost({
      sessionCatalog: false,
      pageSize: 20,
      buildId: "2026-11-17T00:00:00Z-test",
      openStorage: () => disk.storage(),
      createTransport: () => transport,
      realtime: { sync: false },
      now: () => 1_000_000,
    })
    hosts.push(host)
    const ui = new TestContext(host.openContext())
    // The rows of the last visit show at once; their reader is at the top before the core has started.
    ui.subscribeTo(2, { kind: "chatWindow", chatId: thread, anchor: "latest" })
    ui.post({ kind: "ensure", sub: 2, range: "older" })
    ui.post({ kind: "session", action: "start", session: { userId: me, token: "token" } })
    ui.subscribeTo(3, { kind: "chatWindow", chatId: thread, anchor: "latest" })
    await ui.until(() => ui.list(2).length === 40, "an older page from the disk")
    expect(texts(ui, 2).at(0)).toBe("m55")
    // Kept for the window that asked, and once.
    await host.idle()
    expect(ui.list(2).length).toBe(40)
  })

  it("leaves the reader at the unread line on a new connection when its page came late", async () => {
    const empty = seed()
      .filter((model) => model.kind !== DbObjectKind.Message && model.kind !== DbObjectKind.HistoryCoverage)
      .map((model) => (model.kind === DbObjectKind.Dialog ? { ...model, readMaxId: messageId(40), unreadCount: 60 } : model))
    const { host, transport, ui } = await start(20, () => 0, empty, "unread", { queryTimeoutMs: 60 })
    const request = await transport.rpc("getChatHistory", historyRequest(() => true))
    await timesOut(() => ui.window(2)?.failed === true)
    await transport.reply(request, page(30, 50))
    await ui.until(() => ui.list(2).length === 21, "the late answer")
    await host.idle()
    const before = ui.list(2)
    const sent = await reconnect(transport, ui)
    for (let turn = 0; turn < 50; turn += 1) await new Promise<void>((resolve) => setImmediate(resolve))
    const latest = historyRequest((input) => input.beforeId == null && input.afterId == null)
    expect(transport.sent.slice(sent).filter(latest)).toEqual([])
    expect(ui.list(2)).toEqual(before)
  })

  describe("going to a message only the server has", () => {
    /** Only 86..100 are stored. */
    const recent = () => seed().filter((model) => model.kind !== DbObjectKind.Message || Number(model.messageId) > 79)
    const around = historyRequest((input) => (input as { anchorId?: bigint }).anchorId === 40n)
    const openRecent = async () => {
      const opened = await start(20, () => 0, recent())
      await opened.ui.until(() => opened.ui.list(2).length === 15 && opened.ui.window(2)?.loading === "none", "latest")
      return opened
    }
    const tick = async () => {
      for (let turn = 0; turn < 50; turn += 1) await new Promise<void>((resolve) => setImmediate(resolve))
    }

    it("keeps its rows and says it is loading until the answer", async () => {
      const { transport, ui } = await openRecent()
      ui.post({ kind: "ensure", sub: 2, range: { around: messageId(40) } })
      const request = await transport.rpc("getChatHistory", around)
      await tick()
      expect(ui.window(2)?.loading).toBe("initial")
      expect(ui.list(2)).toHaveLength(15)
      // Asked again meanwhile, it is the same trip.
      ui.post({ kind: "ensure", sub: 2, range: { around: messageId(40) } })
      await tick()
      expect(transport.sent.filter(around)).toHaveLength(1)
      await transport.reply(request, page(30, 50))
      await ui.until(() => ui.window(2)?.loading === "none", "arrived")
      expect(texts(ui, 2)).toEqual(ids(30, 50).map((id) => `m${id}`))
    })

    it("stays where it is when the network goes, and a late page does not move it", async () => {
      const { host, transport, ui } = await openRecent()
      ui.post({ kind: "ensure", sub: 2, range: { around: messageId(40) } })
      await transport.rpc("getChatHistory", around)
      ui.post({ kind: "signal", signal: { kind: "online", online: false } })
      await ui.until(() => ui.window(2)?.loading === "none", "stays")
      expect(ui.list(2)).toHaveLength(15)
      // Asked with no network, it says so at once.
      ui.post({ kind: "ensure", sub: 2, range: { around: messageId(40) } })
      await ui.until(() => ui.window(2)?.loading === "initial", "asked")
      await timesOut(() => ui.window(2)?.loading === "none")
      const sent = transport.sent.length
      ui.post({ kind: "signal", signal: { kind: "online", online: true } })
      await tick()
      await transport.open()
      await transport.rpc("getChatHistory", (message) => around(message) && transport.sent.indexOf(message) >= sent)
      for (const request of transport.sent.slice(sent).filter(around)) await transport.reply(request as never, page(30, 50))
      await tick()
      await host.idle()
      expect(texts(ui, 2)).toEqual(ids(86, 100).map((id) => `m${id}`))
    })

    it("opens with the newest stored messages meanwhile, not only the ones in memory", async () => {
      const { ui, transport } = await start(20, () => 0, recent(), { around: messageId(40) })
      await transport.rpc("getChatHistory", around)
      await tick()
      expect(texts(ui, 2)).toEqual(ids(86, 100).map((id) => `m${id}`))
      expect(ui.window(2)?.loading).toBe("initial")
    })

    it("goes back to latest when asked on the way", async () => {
      const { host, transport, ui } = await openRecent()
      ui.post({ kind: "ensure", sub: 2, range: { around: messageId(40) } })
      const request = await transport.rpc("getChatHistory", around)
      ui.post({ kind: "ensure", sub: 2, range: "latest" })
      await ui.until(() => ui.window(2)?.loading === "none", "stays")
      await transport.reply(request, page(30, 50))
      await tick()
      await host.idle()
      expect(texts(ui, 2)).toEqual(ids(86, 100).map((id) => `m${id}`))
      expect(ui.window(2)?.atLatest).toBe(true)
    })
  })

  describe("a stored message far from what is proven", () => {
    /** 86..100 are proven and stored; 12 is stored alone, as a pin or a quoted message is. */
    const pinned = () => [
      ...seed().filter((model) => model.kind !== DbObjectKind.HistoryCoverage && (model.kind !== DbObjectKind.Message || Number(model.messageId) > 79)),
      { kind: DbObjectKind.HistoryCoverage, id: thread, ranges: coverageModelRanges([[86n, HISTORY_TOP]]) } as DbModel,
      row(12),
    ]
    const around = historyRequest((input) => (input as { anchorId?: bigint }).anchorId === 12n)

    it("invariant 5: a jump to it waits for its neighbors instead of showing it next to the latest", async () => {
      const { host, transport, ui } = await start(20, () => 0, pinned())
      await ui.until(() => ui.list(2).length === 15 && ui.window(2)?.loading === "none", "latest")
      const seen = new Set<string>()
      const stop = ui.observe(() => seen.add(texts(ui, 2).join(" ")))
      ui.post({ kind: "ensure", sub: 2, range: { around: messageId(12) } })
      const request = await transport.rpc("getChatHistory", around)
      expect(ui.window(2)?.loading).toBe("initial")
      await transport.reply(request, page(2, 22))
      await ui.until(() => ui.window(2)?.loading === "none", "arrived")
      await host.idle()
      stop()
      const run = (from: number, to: number) => ids(from, to).map((id) => `m${id}`).join(" ")
      expect([...seen]).toEqual([run(86, 100), run(2, 22)])
    })

    it("invariant 5: a chat opened at it shows the latest until its page comes", async () => {
      const { transport, ui } = await start(20, () => 0, pinned(), { around: messageId(12) })
      const request = await transport.rpc("getChatHistory", around)
      await ui.until(() => ui.list(2).length > 0, "the latest")
      expect(texts(ui, 2).at(0)).toBe("m86")
      await transport.reply(request, page(2, 22))
      await ui.until(() => ui.window(2)?.loading === "none", "arrived")
      expect(texts(ui, 2)).toEqual(ids(2, 22).map((id) => `m${id}`))
    })

    it("a jump inside proven history takes its rows from the device, and stops at the hole", async () => {
      const { ui } = await start()
      await ui.until(() => ui.list(2).length === 15 && ui.window(2)?.loading === "none", "latest")
      ui.post({ kind: "ensure", sub: 2, range: { around: messageId(75) } })
      await ui.until(() => texts(ui, 2).at(0) === "m65", "local rows, with nothing answered")
      expect(texts(ui, 2)).toEqual(ids(65, 79).map((id) => `m${id}`))
    })

    it("invariant 5: whatever is stored and wherever the reader goes, no list skips a message (random)", async () => {
      for (let seedNumber = 1; seedNumber <= 25; seedNumber += 1) {
        const random = new SeededRandom(seedNumber)
        // Some numbers were never given out or are deleted.
        const server = ids(1, 200).filter((id) => id === 200 || random.bool(0.85))
        const ranges: [bigint, bigint][] = [[BigInt(random.int(150, 199)), HISTORY_TOP]]
        for (let count = random.int(0, 3); count > 0; count -= 1) {
          const from = random.int(1, 140)
          ranges.push([BigInt(from), BigInt(Math.min(149, from + random.int(0, 40)))])
        }
        const proven = normalizeRanges(ranges)
        const stored = server.filter((id) => certifiedRangeAt(proven, BigInt(id)) !== undefined || random.bool(0.1))
        const rows = [
          ...seed().filter((model) => model.kind !== DbObjectKind.Message && model.kind !== DbObjectKind.HistoryCoverage),
          { kind: DbObjectKind.HistoryCoverage, id: thread, ranges: coverageModelRanges(proven) } as DbModel,
          ...stored.map(row),
        ].map((model) => (model.kind === DbObjectKind.Chat ? { ...model, lastMsgId: messageId(200), date: 1_200 } : model))
        const { transport, ui, host } = await start(20, () => 0, rows)

        const did: string[] = []
        const turns = async (count: number) => {
          for (let turn = 0; turn < count; turn += 1) await new Promise<void>((resolve) => setImmediate(resolve))
        }
        const check = () => {
          const shown = texts(ui, 2).map((text) => Number(text.slice(1)))
          const first = server.indexOf(shown.at(0) ?? 0)
          expect(shown, `seed ${seedNumber} after ${did.join(", ")}`).toEqual(server.slice(first, first + shown.length))
        }
        const answered = new Set<unknown>()
        const answer = async () => {
          for (const request of transport.sent.filter(historyRequest(() => true))) {
            if (answered.has(request) || random.bool(0.3)) continue
            answered.add(request)
            const input = request.body.oneofKind === "rpcCall" ? request.body.rpcCall.input : undefined
            if (input?.oneofKind !== "getChatHistory") continue
            const { beforeId, afterId, anchorId, limit = 60, beforeLimit = 30, afterLimit = 30 } = input.getChatHistory
            const messages =
              beforeId != null
                ? server.filter((id) => id < beforeId).slice(-limit)
                : afterId != null
                  ? server.filter((id) => id > afterId).slice(0, limit)
                  : anchorId != null
                    ? [
                        ...server.filter((id) => id < anchorId).slice(-beforeLimit),
                        ...server.filter((id) => BigInt(id) === anchorId),
                        ...server.filter((id) => id > anchorId).slice(0, afterLimit),
                      ]
                    : server.slice(-limit)
            await transport.reply(request, { oneofKind: "getChatHistory", getChatHistory: { messages: messages.map(wire) } } as never)
          }
        }
        for (let step = 0; step < 25; step += 1) {
          const go = random.weighted({ around: 4, older: 3, newer: 3, latest: 1, answer: 4 })
          if (go !== "answer") {
            const range = go === "around" ? { around: messageId(random.pick(server)) } : go
            did.push(typeof range === "object" ? `around ${range.around}` : range)
            ui.post({ kind: "ensure", sub: 2, range })
          }
          await turns(random.int(0, 20))
          await answer()
          // A row being written shows once it is on disk: give it the time.
          if (random.bool()) {
            await turns(20)
            check()
          }
        }
        await turns(20)
        check()
        await host.shutdown()
        hosts.splice(hosts.indexOf(host), 1)
      }
    }, 60_000)
  })

  it("opens a chat whose read marker is zero at its first message: no message has ID 0, and the server refuses it", async () => {
    const rows = seed()
      .filter((model) => model.kind !== DbObjectKind.Message && model.kind !== DbObjectKind.HistoryCoverage)
      .map((model) => (model.kind === DbObjectKind.Dialog ? { ...model, readMaxId: messageId(0), unreadCount: 100 } : model))
    const { transport } = await start(20, undefined, rows, "unread")
    const request = await transport.rpc("getChatHistory", historyRequest(() => true))
    const input = request.body.oneofKind === "rpcCall" ? request.body.rpcCall.input : undefined
    expect(input?.oneofKind === "getChatHistory" ? input.getChatHistory.anchorId : undefined).toBe(1n)
  })

  it("bounds the memory of a chat with no open window as live messages arrive", async () => {
    const { host, transport, ui } = await start()
    await ui.until(() => texts(ui, 2).length > 0, "window")
    // The chat is left: its window closes.
    ui.post({ kind: "unsubscribe", sub: 2 })
    await host.idle()
    const db = (host as unknown as { account: { db: { get(ref: unknown): unknown; ref(kind: unknown, id: unknown): unknown } } }).account.db
    const resident = () =>
      ids(1, 400).filter((id) => db.get(db.ref(DbObjectKind.Message, messageKey(thread, messageId(id)))) != null).length

    // 300 live messages while nothing shows the chat.
    for (let batch = 0; batch < 3; batch += 1) {
      const updates = ids(101 + batch * 100, 200 + batch * 100).map((id) =>
        newMessageUpdate({ ...wire(id), date: BigInt(1_000 + id) } as never),
      )
      await transport.emitMessage(
        ServerProtocolMessage.create({
          id: BigInt(9_100 + batch),
          body: { oneofKind: "message", message: { payload: { oneofKind: "update", update: { updates } } } },
        } as never),
      )
      await host.idle()
    }
    await new Promise((resolve) => setTimeout(resolve, 20))
    await host.idle()
    // The newest 50, the last message among them; never all 300.
    expect(resident()).toBeLessThanOrEqual(150)
    expect(db.get(db.ref(DbObjectKind.Message, messageKey(thread, messageId(400))))).toBeDefined()
  })
})

