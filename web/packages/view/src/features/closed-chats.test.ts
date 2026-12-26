import type { DialogRow, Intent } from "@inline/core-protocol"
import type { ChatID } from "@inline/ids"
import { expect, it } from "vitest"
import { ClosedChats } from "./closed-chats"
import type { ActionHandle } from "./intent-outcome"
import { cid, dialogRow } from "./test-support"

/** A sidebar that does what it is told, as the core does. `P…` ids below 10 start pinned. */
const setup = (pinned: readonly number[], open: readonly number[], options: { listed?: boolean; refuse?: Intent["kind"]; wait?: Promise<void> } = {}) => {
  const lanes = { pinned: pinned.map(cid), open: open.map(cid) }
  const rows = new Map<ChatID, DialogRow>()
  for (const id of pinned) rows.set(cid(id), dialogRow(id, { chatId: cid(id), pinned: true, open: true }))
  for (const id of open) rows.set(cid(id), dialogRow(id, { chatId: cid(id), open: true }))
  const sent: Intent[] = []
  const change = (chatId: ChatID, patch: Partial<DialogRow>) => {
    const row = { ...rows.get(chatId)!, ...patch }
    rows.set(chatId, row)
    for (const lane of Object.values(lanes)) if (lane.includes(chatId)) lane.splice(lane.indexOf(chatId), 1)
    return row
  }
  const run = (intent: Intent) => {
    sent.push(intent)
    if (intent.kind === options.refuse) return "rejected"
    if (intent.kind === "setDialogOpen") {
      const row = change(intent.chatId, { open: intent.open })
      if (intent.open) lanes.open.unshift(row.chatId)
    } else if (intent.kind === "setDialogPinned") {
      change(intent.chatId, { pinned: intent.pinned })
      ;(intent.pinned ? lanes.pinned : lanes.open).unshift(intent.chatId)
    } else if (intent.kind === "setDialogArchived") {
      rows.set(intent.chatId, { ...rows.get(intent.chatId)!, archived: intent.archived })
    } else if (intent.kind === "moveDialog") {
      const lane = intent.pinned ? lanes.pinned : lanes.open
      const at = intent.after === undefined ? 0 : lane.indexOf(intent.after) + 1
      // Only between two that are beside each other.
      if (lane[at] !== intent.before) return "rejected"
      change(intent.chatId, { open: true, pinned: intent.pinned, archived: false })
      lane.splice(at, 0, intent.chatId)
    }
    return "accepted"
  }
  const handle = (intent: Intent) =>
    (options.wait ? options.wait.then(() => ({ status: run(intent) })) : Promise.resolve({ status: run(intent) })) as unknown as ActionHandle
  const chats = new ClosedChats({
    send: handle,
    try: handle,
    dialog: (chatId) => {
      const orderIn = (lane: readonly ChatID[]) => (lane.includes(chatId) ? { [lane === lanes.pinned ? "pinnedOrder" : "order"]: String.fromCharCode(65 + lane.indexOf(chatId)) } : {})
      return rows.has(chatId) ? { ...rows.get(chatId)!, ...orderIn(lanes.pinned), ...orderIn(lanes.open) } : undefined
    },
    lane: (wanted) => (options.listed === false ? undefined : wanted ? lanes.pinned : lanes.open),
  })
  const order = () => [...lanes.pinned.map((id) => `${id}!`), ...lanes.open.map(String)].join(" ")
  return { chats, order, sent, rows, lanes }
}

const settled = () => new Promise((resolve) => setTimeout(resolve))

it("puts a closed chat back where it was, also when what was beside it has gone", async () => {
  const t = setup([1], [11, 12, 13, 14])
  t.chats.close([cid(13)])
  expect(t.order()).toBe("1! 11 12 14")
  await t.chats.undo()
  expect(t.order()).toBe("1! 11 12 13 14")
  expect(t.chats.canUndo.peek()).toBe(false)

  t.chats.close([cid(13)])
  t.chats.close([cid(12)])
  t.chats.close([cid(11)])
  await t.chats.undo()
  await t.chats.undo()
  await t.chats.undo()
  expect(t.order()).toBe("1! 11 12 13 14")
})

it("unpins a pinned chat it closes, and pins it again at its place", async () => {
  const t = setup([1, 2, 3], [11])
  t.chats.close([cid(2)])
  expect(t.order()).toBe("1! 3! 11")
  await t.chats.undo()
  expect(t.order()).toBe("1! 2! 3! 11")
})

it("brings all chats closed together back at once, but the one opened again since", async () => {
  const t = setup([1], [11, 12, 13])
  t.chats.close([cid(11), cid(12), cid(13)])
  expect(t.order()).toBe("1!")
  await t.chats.undo()
  expect(t.order()).toBe("1! 11 12 13")

  t.chats.close([cid(11), cid(13)])
  t.rows.set(cid(13), { ...t.rows.get(cid(13))!, open: true })
  const before = t.sent.length
  await t.chats.undo()
  expect(t.sent.slice(before).map((intent) => "chatId" in intent && intent.chatId)).toEqual([cid(11)])
})

it("puts it back in its place also while another list shows, and before the closing has come through", async () => {
  const options: { listed: boolean; wait?: Promise<void> } = { listed: true }
  const t = setup([1, 2], [11, 12, 13], options)
  let arrive = () => {}
  options.wait = new Promise((resolve) => (arrive = resolve))
  t.chats.close([cid(11), cid(12)])
  t.chats.close([cid(1)])
  const undone = [t.chats.undo(), t.chats.undo()]
  options.listed = false
  await settled()
  expect(t.sent).toEqual([])
  arrive()
  await Promise.all(undone)
  expect(t.order()).toBe("1! 2! 11 12 13")
})

it.each([true, false])("goes below what it was below, also when others were moved around it (in the list: %s)", async (listed) => {
  const options = { listed: true }
  const t = setup([], [11, 12, 13, 14, 15], options)
  // The one below it goes above the one above it.
  t.chats.close([cid(13)])
  t.lanes.open.splice(0, 4, ...[14, 11, 12, 15].map(cid))
  options.listed = listed
  await t.chats.undo()
  expect(t.order()).toBe("14 11 12 13 15")
  // Another one is put where it was.
  options.listed = true
  t.chats.close([cid(13)])
  t.lanes.open.splice(0, 4, ...[14, 12, 11, 15].map(cid))
  options.listed = listed
  await t.chats.undo()
  expect(t.order()).toBe("14 12 13 11 15")
})

it("opens it at the top when its place is not known or refused", async () => {
  for (const options of [{ listed: false }, { refuse: "moveDialog" as const }]) {
    const t = setup([], [11, 12, 13], options)
    t.chats.close([cid(13)])
    await t.chats.undo()
    expect(t.order()).toBe("13 11 12")
  }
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
  await Promise.resolve()
  await Promise.resolve()
  expect(offered).toBe(false)
  expect(refused.chats.canUndo.peek()).toBe(false)
})
