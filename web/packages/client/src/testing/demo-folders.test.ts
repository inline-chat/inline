import { rowKey, type Intent, type IntentResult, type SidebarNeighbor } from "@inline/core-protocol"
import type { ChatID, UserID } from "@inline/ids"
import { Log } from "@inline/log"
import { afterEach, expect, it } from "vitest"
import { CoreHost } from "../host/core-host"
import { FakeDisk, TestContext } from "../host/__tests__/fixtures"
import { DEMO_USER_ID } from "./demo-protocol"
import { DemoWorld, memoryWorldStore } from "./demo-world"
import { useFakeTime, type FakeTime } from "./virtual-clock"

/**
 * The sidebar's folders end to end: the real core against the demo server,
 * whose rules for them are the server's. Every move is looked at twice, as it
 * shows at once and as it stands once the server has answered.
 */

let time: FakeTime
let host: CoreHost | undefined
let world: DemoWorld | undefined
let ui: TestContext

const settle = async <T,>(promise: Promise<T>): Promise<T> => {
  let done = false
  void promise.finally(() => (done = true)).catch(() => undefined)
  await time.runUntil(() => done, { stepMs: 50, maxMs: 120_000 })
  return promise
}
const until = (predicate: () => boolean, description: string) => time.runUntil(predicate, { stepMs: 50, maxMs: 60_000, description })

afterEach(async () => {
  await stop()
  time.dispose()
})

const stop = async () => {
  if (host) await settle(host.shutdown())
  if (world) await settle(world.dispose())
  host = world = undefined
}

const store = memoryWorldStore
const start = async (disk = new FakeDisk(), saved = store()) => {
  world = new DemoWorld({ seed: 7, scale: "team", storage: "memory", store: saved, onWake: () => ui?.post({ kind: "signal", signal: { kind: "wake" } }), logger: new Log("Demo", { sink: false }) })
  host = new CoreHost({
    buildId: "2026-12-30T00:00:00Z-folders",
    openStorage: () => disk.storage(),
    createTransport: () => world!.transport,
    realtime: { connection: { backoffDelayMs: () => 500 } },
    logger: new Log("Demo", { sink: false }),
  })
  ui = new TestContext(host.openContext())
  ui.post({ kind: "session", action: "start", session: { userId: DEMO_USER_ID as UserID, token: "demo" } })
  ui.subscribeTo(1, { kind: "core" })
  ui.subscribeTo(2, { kind: "sidebar", mode: "inbox" })
  await settle(world.ready)
  await until(() => ui.core(1)?.connection === "connected" && ui.list(2).length > 0, "the sidebar")
  await synced()
  return { disk, saved }
}

const synced = async () => {
  await settle(host!.idle())
  await time.settle()
}

const PEOPLE: Record<string, string> = { 2: "Ava", 3: "Noah", 6: "Priya", 9000: "Agent" }
const titleOf = (chatId: ChatID) => {
  const row = ui.state.rows.get(rowKey("chat", chatId))
  return row?.kind === "chat" ? row.title || PEOPLE[row.peerUserId ?? ""] || "?" : "?"
}

/** The sidebar as text: what is in a folder, or is a thread under its chat, stands in from it. */
const tree = (): string[] => {
  const resource = ui.state.resources.get(2)
  const parents = resource?.kind === "sidebar" ? resource.parents : {}
  const depth = (key: string): number => (parents[key as never] ? 1 + depth(parents[key as never]!) : 0)
  return ui.list(2).map((key) => {
    const row = ui.state.rows.get(key)
    const title = row?.kind === "folder" ? `[${row.title ?? ""}]` : row?.kind === "dialog" ? titleOf(row.chatId) : "?"
    const pinned = row?.kind === "folder" ? row.pinnedOrder !== undefined : row?.kind === "dialog" && row.pinned
    return `${"  ".repeat(depth(key))}${pinned ? "^" : ""}${title}`
  })
}
const around = (title: string, above = 1, below = 1) => {
  const at = tree().findIndex((line) => line.endsWith(title) || line.endsWith(`[${title}]`))
  return tree().slice(Math.max(0, at - above), at + below + 1)
}

const chat = (title: string): ChatID => {
  for (const row of ui.state.rows.values()) if (row.kind === "chat" && titleOf(row.id) === title) return row.id
  throw new Error(`No chat "${title}"`)
}
const folder = (title: string | undefined): string => {
  for (const row of ui.state.rows.values()) if (row.kind === "folder" && row.title === title) return row.id
  throw new Error(`No folder "${title}"`)
}
const inFolder = (title: string): SidebarNeighbor => ({ folderId: folder(title) })

/** Where a chat stands, as the closed chats remember it. */
const placeOf = (title: string) => {
  const chatId = chat(title)
  for (const row of ui.state.rows.values()) {
    if (row.kind !== "dialog" || row.chatId !== chatId) continue
    const { order, pinnedOrder, folderId } = row
    return { chatId, order, folderId, ...(row.pinned ? { pinnedOrder } : {}) }
  }
  throw new Error(`"${title}" is not in the sidebar`)
}

let count = 0
/** Runs it, and says how the sidebar was as soon as it was asked. */
const run = async (intent: Intent): Promise<{ result: IntentResult; first: string[] }> => {
  const tx = `t${(count += 1)}`
  ui.post({ kind: "intent", tx, intent })
  await until(() => ui.result(tx) !== undefined, "an answer")
  const first = tree()
  await until(() => !["accepted"].includes(ui.result(tx)!.status), "the end of it")
  await synced()
  return { result: ui.result(tx)!, first }
}

/** Runs a move, which shows at once and stays so. */
const move = async (intent: Intent) => {
  const { result, first } = await run(intent)
  expect(result.status).toBe("confirmed")
  expect(tree()).toEqual(first)
}

const boot = () => {
  time = useFakeTime({ startMs: Date.UTC(2026, 10, 17, 9) })
  return start()
}

it("puts a chat into a folder, moves it there, and takes it out again", async () => {
  await boot()
  expect(around("Planning", 1, 3)).toEqual(["Agent", "[Planning]", "  Weekly planning", "  Q1 roadmap", "  Customer calls"])
  const folderId = folder("Planning")
  await move({ kind: "moveDialog", chatId: chat("Onboarding flow"), pinned: false, folderId, after: chat("Weekly planning"), before: chat("Q1 roadmap") })
  expect(around("Planning", 0, 4)).toEqual(["[Planning]", "  Weekly planning", "  Onboarding flow", "  Q1 roadmap", "  Customer calls"])
  await move({ kind: "moveDialog", chatId: chat("Customer calls"), pinned: false, folderId, before: chat("Weekly planning") })
  await move({ kind: "moveDialog", chatId: chat("Onboarding flow"), pinned: false, folderId, after: chat("Q1 roadmap") })
  expect(around("Planning", 0, 4)).toEqual(["[Planning]", "  Customer calls", "  Weekly planning", "  Q1 roadmap", "  Onboarding flow"])
  // Out of it: below the folder means below its chats.
  const next = around("Onboarding flow")[2]!
  await move({ kind: "moveDialog", chatId: chat("Weekly planning"), pinned: false, after: inFolder("Planning"), before: chat(next) })
  expect(around("Onboarding flow", 3, 2)).toEqual(["[Planning]", "  Customer calls", "  Q1 roadmap", "  Onboarding flow", "Weekly planning", next])
  await move({ kind: "moveDialog", chatId: chat("Q1 roadmap"), pinned: true, after: chat("Design reviews") })
  expect(around("Q1 roadmap", 1, 0)).toEqual(["^Design reviews", "^Q1 roadmap"])
})

it("adds a chat at a folder's end, a pinned one without its pin", async () => {
  await boot()
  await move({ kind: "moveDialog", chatId: chat("Design reviews"), pinned: false, folderId: folder("Planning") })
  expect(around("Design reviews", 1, 0)).toEqual(["  Customer calls", "  Design reviews"])
})

it("makes a folder where its chat stood, names it, and moves it with what is in it", async () => {
  await boot()
  const order = placeOf("Release notes 2.4").order!
  const before = tree().indexOf("Release notes 2.4")
  expect((await run({ kind: "createFolder", chatIds: [chat("Release notes 2.4")], title: " Writing ", emoji: "✍️", place: { order } })).result.status).toBe("confirmed")
  expect(tree().slice(before, before + 2)).toEqual(["[Writing]", "  Release notes 2.4"])
  await run({ kind: "updateFolder", folderId: folder("Writing"), title: "Words", emoji: null })
  expect(ui.state.rows.get(rowKey("folder", folder("Words")))).not.toHaveProperty("emoji", "✍️")
  await run({ kind: "moveFolder", folderId: folder("Words"), pinned: false, after: chat("Noah"), before: chat("Lunch") })
  expect(around("Lunch", 2, 0)).toEqual(["[Words]", "  Release notes 2.4", "Lunch"])
  await run({ kind: "moveFolder", folderId: folder("Words"), pinned: false, after: inFolder("Planning"), before: chat("Priya") })
  expect(around("Words", 1, 1)).toEqual(["  Customer calls", "[Words]", "  Release notes 2.4"])
  await run({ kind: "moveFolder", folderId: folder("Words"), pinned: true })
  expect(around("Words", 1, 1)).toEqual(["^Design reviews", "^[Words]", "  Release notes 2.4"])
  await run({ kind: "moveFolder", folderId: folder("Words"), pinned: true, before: chat("Launch week") })
  expect(tree().slice(0, 3)).toEqual(["^[Words]", "  Release notes 2.4", "^Launch week"])
  await run({ kind: "moveFolder", folderId: folder("Words"), pinned: false })
  expect(around("Words", 1, 1)).toEqual(["  Customer calls", "[Words]", "  Release notes 2.4"])
})

it("takes a folder away with its chats, or leaves them where they were", async () => {
  await boot()
  const planning = folder("Planning")
  await run({ kind: "deleteFolder", folderId: planning, closeChats: false })
  expect(around("Weekly planning", 1, 2)).toEqual(["Agent", "Weekly planning", "Q1 roadmap", "Customer calls"])
  await run({ kind: "createFolder", chatIds: [chat("Weekly planning"), chat("Q1 roadmap")] })
  expect(around("Weekly planning", 1, 1)).toEqual(["[]", "  Weekly planning", "  Q1 roadmap"])
  await run({ kind: "deleteFolder", folderId: folder(undefined), closeChats: true })
  expect(tree().join()).not.toMatch(/Weekly planning|Q1 roadmap|\[\]/)
})

it("puts a closed chat back where it was: in its folder, among the pinned, or between two", async () => {
  await boot()
  const was = tree()
  for (const title of ["Q1 roadmap", "Design reviews", "Release notes 2.4"]) {
    const place = placeOf(title)
    if (place.pinnedOrder) await run({ kind: "setDialogPinned", chatId: place.chatId, pinned: false })
    await move({ kind: "setDialogOpen", chatId: place.chatId, open: false })
    expect(tree().join()).not.toContain(title)
    await move({ kind: "restoreDialog", ...place })
    expect(tree()).toEqual(was)
  }
})

it("puts a chat back above what took its place, and out of a folder that is gone", async () => {
  await boot()
  const [roadmap, notes] = [placeOf("Q1 roadmap"), placeOf("Release notes 2.4")]
  await run({ kind: "setDialogOpen", chatId: roadmap.chatId, open: false })
  await run({ kind: "setDialogOpen", chatId: notes.chatId, open: false })
  await run({ kind: "createFolder", chatIds: [], title: "Here", place: { order: notes.order! } })
  await run({ kind: "deleteFolder", folderId: folder("Planning"), closeChats: false })
  await move({ kind: "restoreDialog", ...notes })
  await move({ kind: "restoreDialog", ...roadmap })
  expect(around("Here", 0, 1)).toEqual(["[Here]", "Release notes 2.4"])
  expect(around("Q1 roadmap")).toEqual(["Weekly planning", "Q1 roadmap", "Customer calls"])
})

it("keeps a move into a folder made offline over a restart, and refuses what needs the server", async () => {
  const { disk, saved } = await boot()
  const folderId = folder("Planning")
  await settle(world!.handle({ kind: "network", online: false }))
  await until(() => ui.core(1)?.connection !== "connected", "offline")
  ui.post({ kind: "intent", tx: "in", intent: { kind: "moveDialog", chatId: chat("Lunch"), pinned: false, folderId, after: chat("Weekly planning"), before: chat("Q1 roadmap") } })
  await until(() => ui.result("in")?.status === "accepted", "accepted")
  const shown = tree()
  expect(around("Lunch")).toEqual(["  Weekly planning", "  Lunch", "  Q1 roadmap"])
  ui.post({ kind: "intent", tx: "no", intent: { kind: "deleteFolder", folderId, closeChats: true } })
  await until(() => ui.result("no") !== undefined, "an answer")
  expect(ui.result("no")?.status).toBe("rejected")
  await stop()
  await start(disk, saved)
  await synced()
  expect(tree()).toEqual(shown)
  expect(world!.server!.chatsInFolder(1n)).toHaveLength(4)
})

it("puts a chat below a folder that stands among another one's chats", async () => {
  await boot()
  // As two devices can leave it: a folder made with its order between those of Planning's chats.
  await run({ kind: "createFolder", chatIds: [], title: "Inside", place: { order: placeOf("Weekly planning").order! } })
  expect(around("Inside", 1, 0)).toEqual(["  Customer calls", "[Inside]"])
  await move({ kind: "moveDialog", chatId: chat("Lunch"), pinned: false, after: inFolder("Planning"), before: inFolder("Inside") })
  expect(around("Lunch")).toEqual(["  Customer calls", "Lunch", "[Inside]"])
})

it("keeps a chat in its folder that is moved in a space's list, which shows no folders", async () => {
  await boot()
  const folderId = folder("Planning")
  await move({ kind: "moveDialog", chatId: chat("Weekly planning"), pinned: false, after: chat("Customer calls"), keepsFolder: true })
  expect(around("Planning", 0, 3)).toEqual(["[Planning]", "  Q1 roadmap", "  Customer calls", "  Weekly planning"])
  await run({ kind: "moveFolder", folderId, pinned: true })
  await move({ kind: "moveDialog", chatId: chat("Design reviews"), pinned: false, folderId, after: chat("Q1 roadmap"), before: chat("Customer calls") })
  await move({ kind: "moveDialog", chatId: chat("Design reviews"), pinned: true, before: chat("Launch week"), keepsFolder: true })
  expect(around("Design reviews", 2, 1)).toEqual(["^[Planning]", "  Q1 roadmap", "  ^Design reviews", "  Customer calls"])
})

it("refuses a place that is not there", async () => {
  await boot()
  const was = tree()
  const refused = async (intent: Intent) => expect((await run(intent)).result).toMatchObject({ status: "rejected", reason: "invalid" })
  await refused({ kind: "moveDialog", chatId: chat("Lunch"), pinned: false, folderId: "99" })
  await refused({ kind: "moveDialog", chatId: chat("Lunch"), pinned: false, folderId: folder("Planning"), after: chat("Release notes 2.4") })
  await refused({ kind: "moveDialog", chatId: chat("Lunch"), pinned: true, after: inFolder("Planning") })
  await refused({ kind: "moveFolder", folderId: "99", pinned: true })
  expect(tree()).toEqual(was)
})
