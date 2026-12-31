import type { DialogRow, FolderRow, Intent } from "@inline/core-protocol"
import type { ChatID } from "@inline/ids"
import { expect, it } from "vitest"
import { ClosedChats } from "./closed-chats"
import type { ActionHandle } from "./intent-outcome"
import { cid, dialogRow } from "./test-support"

/** A core that does what it is told: a chat that is closed has no order any more. */
const setup = (pinned: readonly number[], open: readonly number[], options: { refuse?: Intent["kind"]; retryable?: boolean; wait?: Promise<void> } = {}) => {
  const rows = new Map<ChatID, DialogRow>()
  const at = (index: number) => String.fromCharCode(65 + index)
  pinned.forEach((id, index) => rows.set(cid(id), dialogRow(id, { chatId: cid(id), pinned: true, open: true, order: `p${id}`, pinnedOrder: at(index) })))
  open.forEach((id, index) => rows.set(cid(id), dialogRow(id, { chatId: cid(id), open: true, order: at(index) })))
  const folders: Extract<Intent, { kind: "createFolder" }>[] = []
  const sent: Intent[] = []
  const change = (chatId: ChatID, patch: { [Field in keyof DialogRow]?: DialogRow[Field] | undefined }) => rows.set(chatId, { ...rows.get(chatId)!, ...patch } as DialogRow)
  const run = (intent: Intent) => {
    sent.push(intent)
    if (intent.kind === options.refuse) return { status: "rejected", retryable: options.retryable ?? false }
    if (intent.kind === "setDialogOpen") change(intent.chatId, { open: intent.open, order: undefined, folderId: undefined })
    if (intent.kind === "setDialogPinned") change(intent.chatId, { pinned: intent.pinned, pinnedOrder: undefined })
    if (intent.kind === "setDialogArchived") change(intent.chatId, { archived: intent.archived })
    if (intent.kind === "restoreDialog") {
      const { chatId, order, pinnedOrder, folderId } = intent
      change(chatId, { open: true, order, pinnedOrder, folderId, pinned: pinnedOrder !== undefined })
    }
    if (intent.kind === "createFolder") {
      folders.push(intent)
      for (const chatId of intent.chatIds) change(chatId, { open: true })
    }
    if (intent.kind === "deleteFolder") for (const row of rows.values()) if (row.folderId === intent.folderId) change(row.chatId, { open: false, order: undefined, folderId: undefined })
    return { status: "accepted" }
  }
  const chats = new ClosedChats({
    send: (intent) => (options.wait ? options.wait.then(() => run(intent)) : Promise.resolve(run(intent))) as unknown as ActionHandle,
    dialog: (chatId) => rows.get(chatId),
  })
  const order = () => {
    const lane = (pinned: boolean, field: "order" | "pinnedOrder") =>
      Array.from(rows.values())
        .filter((row) => (pinned ? row.pinned : row.open && !row.pinned))
        .sort((left, right) => ((left[field] ?? "") < (right[field] ?? "") ? -1 : 1))
        .map((row) => `${row.chatId}${pinned ? "!" : ""}`)
    return [...lane(true, "pinnedOrder"), ...lane(false, "order")].join(" ")
  }
  return { chats, order, sent, rows, folders, change }
}

const settled = () => new Promise((resolve) => setTimeout(resolve))

it("puts closed chats back where they were, a pinned one pinned and one of a folder in it", async () => {
  const t = setup([1, 2, 3], [11, 12, 13, 14])
  t.change(cid(12), { folderId: "7" })
  const before = new Map(t.rows)
  for (const id of [13, 2, 12, 11]) t.chats.close([cid(id)])
  expect(t.order()).toBe("1! 3! 14")
  for (let left = 4; left > 0; left -= 1) await t.chats.undo()
  expect(t.order()).toBe("1! 2! 3! 11 12 13 14")
  expect(t.rows.get(cid(12))).toMatchObject({ folderId: "7", order: "B" })
  expect(t.rows.get(cid(2))).toMatchObject(before.get(cid(2))!)
  expect(t.chats.canUndo.peek()).toBe(false)
})

it("brings all chats closed together back at once, but the one opened again since", async () => {
  const t = setup([1], [11, 12, 13])
  t.chats.close([cid(11), cid(12), cid(13)])
  expect(t.order()).toBe("1!")
  await t.chats.undo()
  expect(t.order()).toBe("1! 11 12 13")

  t.chats.close([cid(11), cid(13)])
  await settled()
  t.change(cid(13), { open: true })
  const before = t.sent.length
  await t.chats.undo()
  expect(t.sent.slice(before)).toEqual([{ kind: "restoreDialog", chatId: cid(11), order: "A" }])
})

it("takes it back only once the closing has come through", async () => {
  let arrive = () => {}
  const t = setup([1], [11, 12], { wait: new Promise((resolve) => (arrive = resolve)) })
  t.chats.close([cid(11)])
  t.chats.close([cid(1)])
  const undone = [t.chats.undo(), t.chats.undo()]
  await settled()
  expect(t.sent).toEqual([])
  arrive()
  await Promise.all(undone)
  await settled()
  expect(t.order()).toBe("1! 11 12")
})

const folder: FolderRow = { kind: "folder", id: "7", title: "Team", emoji: "🌱", order: "B" }

it("makes a folder closed with its chats again, without the chat opened since", async () => {
  const t = setup([], [11, 12, 13])
  t.change(cid(12), { folderId: "7" })
  t.change(cid(13), { folderId: "7" })
  t.chats.closeFolder(folder, [cid(12), cid(13)])
  await settled()
  expect(t.order()).toBe("11")
  t.change(cid(13), { open: true, order: "Z" })
  await t.chats.undo()
  expect(t.folders).toEqual([{ kind: "createFolder", chatIds: [cid(12)], title: "Team", emoji: "🌱", place: { order: "B" } }])
  expect(t.chats.canUndo.peek()).toBe(false)
})

it("keeps a closed folder for another try without a connection, and forgets one that was not closed", async () => {
  for (const retryable of [true, false]) {
    const t = setup([], [11], { refuse: "createFolder", retryable })
    t.chats.closeFolder({ ...folder, pinnedOrder: "M" }, [])
    await t.chats.undo()
    expect(t.sent.at(-1)).toMatchObject({ place: { order: "B", pinnedOrder: "M" } })
    expect(t.chats.canUndo.peek()).toBe(retryable)
  }
  const refused = setup([], [11], { refuse: "deleteFolder", retryable: true })
  refused.chats.closeFolder(folder, [])
  await settled()
  expect(refused.chats.canUndo.peek()).toBe(false)
})

it("unarchives an archived chat, once, from its toast or the command, and offers nothing when it was refused", async () => {
  const t = setup([], [11, 12])
  let undo = () => {}
  t.chats.archive(cid(11), (take) => (undo = take))
  await Promise.resolve()
  t.chats.close([cid(12)])
  undo()
  undo()
  await settled()
  expect(t.sent.map((intent) => intent.kind)).toEqual(["setDialogArchived", "setDialogOpen", "setDialogArchived"])
  expect(t.rows.get(cid(11))!.archived).toBe(false)
  await t.chats.undo()
  expect(t.order()).toBe("11 12")

  const refused = setup([], [11], { refuse: "setDialogArchived" })
  let offered = false
  refused.chats.archive(cid(11), () => (offered = true))
  await settled()
  expect(offered).toBe(false)
  expect(refused.chats.canUndo.peek()).toBe(false)
})
