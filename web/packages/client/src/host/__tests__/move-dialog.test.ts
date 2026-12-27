import { RpcError_Code } from "@inline-chat/protocol/core"
import type { DialogRow } from "@inline/core-protocol"
import { chatId as makeChatId } from "@inline/ids"
import { afterEach, describe, expect, it } from "vitest"
import { DbObjectKind, type Dialog } from "../../database/models"
import { DbQueryPlanType } from "../../database/types"
import { encodeChat, encodeDialog } from "../../testing/server-model"
import { inputPeerChatId } from "../../testing/server-model/protocol"
import { ModelHost } from "./model-host"

/** Moving a chat by hand, against the real host: one order travels, and the list shows it before the server answers. */

const running: ModelHost[] = []
afterEach(async () => {
  for (const host of running.splice(0)) await host.dispose()
})

type Placed = { pinned?: boolean; pinnedOrder?: string; order?: string; open?: boolean; archived?: boolean }

const boot = async (chats: Record<string, Placed>) => {
  const mh = new ModelHost()
  running.push(mh)
  mh.model.addUser(2n, "Ada")
  const placed = new Map<bigint, Placed>()
  for (const [id, place] of Object.entries(chats)) {
    mh.model.addChat({ id: BigInt(id), title: `C${id}`, participants: [2n] })
    placed.set(BigInt(id), { open: true, ...place })
  }
  const sent: Placed[] = []
  mh.respond = (_method, input) => {
    if (input.oneofKind !== "updateDialogOrder") return undefined
    const { peerId, pinned, pinnedOrder, order } = input.updateDialogOrder
    const chat = mh.model.chats.get(inputPeerChatId(peerId)!)!
    const change = { ...(pinned != null ? { pinned } : {}), ...(pinnedOrder != null ? { pinnedOrder } : {}), ...(order != null ? { order } : {}) }
    sent.push(change)
    const now = { ...placed.get(chat.id), ...change, ...(pinned != null ? { open: true, archived: false } : {}) }
    placed.set(chat.id, now)
    const dialog = { ...encodeDialog(chat, mh.model.dialogs.get(chat.id)!, mh.model.unreadCount(chat.id)), ...now }
    return { result: { oneofKind: "updateDialogOrder", updateDialogOrder: { chat: encodeChat(chat), dialog } } }
  }
  await mh.seedDisk([], (db) => {
    for (const dialog of db.queryCollection<DbObjectKind.Dialog, Dialog, DbQueryPlanType.Objects>(DbQueryPlanType.Objects, DbObjectKind.Dialog, () => true)) {
      db.replace({ ...dialog, ...placed.get(BigInt(dialog.chatId!)) })
    }
  })
  await mh.start()
  mh.ui.subscribeTo(2, { kind: "sidebar", mode: "inbox" })
  await mh.until(() => mh.ui.list(2).length > 0, "sidebar")
  return { mh, sent }
}

const chats = (mh: ModelHost) => (mh.ui.rows(2) as DialogRow[]).map((row) => Number(row.chatId))
const id = makeChatId
const offline = async (mh: ModelHost) => {
  mh.ui.post({ kind: "signal", signal: { kind: "online", online: false } })
  await mh.until(() => mh.ui.core(1)?.connection === "waitingForNetwork", "offline")
}

describe("moving a chat in the sidebar", () => {
  it("puts it between its neighbors with one order", async () => {
    const { mh, sent } = await boot({ 11: { order: "B" }, 12: { order: "D" }, 13: { order: "F" } })
    expect(chats(mh)).toEqual([11, 12, 13])
    mh.intent("m", { kind: "moveDialog", chatId: id(13), pinned: false, after: id(11), before: id(12) })
    expect((await mh.final("m")).status).toBe("confirmed")
    expect(chats(mh)).toEqual([11, 13, 12])
    expect(sent).toEqual([{ order: "C" }])
  })

  it("pins it among the pinned chats and unpins it among the others", async () => {
    const { mh, sent } = await boot({ 11: { pinned: true, pinnedOrder: "B", order: "x" }, 12: { pinned: true, pinnedOrder: "D", order: "y" }, 13: { order: "F" }, 14: { order: "H" } })
    mh.intent("in", { kind: "moveDialog", chatId: id(14), pinned: true, after: id(11), before: id(12) })
    expect((await mh.final("in")).status).toBe("confirmed")
    expect(chats(mh)).toEqual([11, 14, 12, 13])
    mh.intent("out", { kind: "moveDialog", chatId: id(11), pinned: false, after: id(13) })
    expect((await mh.final("out")).status).toBe("confirmed")
    expect(chats(mh)).toEqual([14, 12, 13, 11])
    expect(sent).toEqual([{ pinned: true, pinnedOrder: "C" }, { pinned: false, order: "c" }])
  })

  it("shows it at once offline, keeps it over a restart, and sends it later", async () => {
    const { mh, sent } = await boot({ 11: { pinned: true, pinnedOrder: "B", open: false }, 12: { order: "D" }, 13: { order: "F" } })
    await offline(mh)
    mh.intent("m", { kind: "moveDialog", chatId: id(11), pinned: false, after: id(12), before: id(13) })
    await mh.until(() => mh.ui.result("m")?.status === "accepted", "accepted")
    // It was in the list only as a pinned chat: unpinned by hand it stays in the sidebar.
    expect(chats(mh)).toEqual([12, 11, 13])
    expect(sent).toEqual([])
    await mh.stop()
    await mh.start()
    mh.ui.subscribeTo(2, { kind: "sidebar", mode: "inbox" })
    await mh.until(() => sent.length === 1, "sent")
    await mh.synced()
    expect(chats(mh)).toEqual([12, 11, 13])
    expect(sent).toEqual([{ pinned: false, order: "E" }])
  })

  it("takes an archived chat out of the archive, also one that was archived pinned or open", async () => {
    const { mh, sent } = await boot({ 11: { order: "B" }, 12: { order: "D", archived: true }, 13: { pinned: true, pinnedOrder: "D", open: true, archived: true } })
    expect(chats(mh)).toEqual([11])
    mh.intent("one", { kind: "moveDialog", chatId: id(12), pinned: false, after: id(11) })
    mh.intent("two", { kind: "moveDialog", chatId: id(13), pinned: true })
    await mh.until(() => chats(mh).length === 3, "both back")
    expect(chats(mh)).toEqual([13, 11, 12])
    expect(sent.map((change) => change.pinned)).toEqual([false, true])
  })

  it("goes back when the server refuses", async () => {
    const { mh } = await boot({ 11: { order: "B" }, 12: { order: "D" }, 13: { pinned: true, pinnedOrder: "D", open: false } })
    mh.fail = (input) => (input.oneofKind === "updateDialogOrder" ? RpcError_Code.BAD_REQUEST : undefined)
    expect(chats(mh)).toEqual([13, 11, 12])
    mh.intent("m", { kind: "moveDialog", chatId: id(13), pinned: false, after: id(12) })
    expect(await mh.final("m")).toMatchObject({ status: "rejected", reason: "server" })
    expect(chats(mh)).toEqual([13, 11, 12])
  })

  it("goes back to where the server has it when two moves in a row are refused, also over a restart", async () => {
    for (const restart of [false, true]) {
      const { mh } = await boot({ 11: { order: "B" }, 12: { order: "D" }, 13: { order: "F" } })
      mh.fail = (input) => (input.oneofKind === "updateDialogOrder" ? RpcError_Code.BAD_REQUEST : undefined)
      if (restart) await offline(mh)
      mh.intent("one", { kind: "moveDialog", chatId: id(13), pinned: false, after: id(11), before: id(12) })
      mh.intent("two", { kind: "moveDialog", chatId: id(13), pinned: false, before: id(11) })
      if (restart) {
        await mh.until(() => chats(mh)[0] === 13, "the second place")
        await mh.stop()
        await mh.start()
        mh.ui.subscribeTo(2, { kind: "sidebar", mode: "inbox" })
        await mh.until(() => mh.ui.list(2).length === 3, "sidebar")
        await mh.synced()
      } else {
        expect(await mh.final("two")).toMatchObject({ status: "rejected", reason: "server" })
      }
      expect(chats(mh)).toEqual([11, 12, 13])
    }
  })

  it("stays at the first place when only the second move is refused", async () => {
    const { mh } = await boot({ 11: { order: "B" }, 12: { order: "D" }, 13: { order: "F" } })
    let asked = 0
    mh.fail = (input) => (input.oneofKind === "updateDialogOrder" && ++asked === 2 ? RpcError_Code.BAD_REQUEST : undefined)
    mh.intent("one", { kind: "moveDialog", chatId: id(13), pinned: false, after: id(11), before: id(12) })
    mh.intent("two", { kind: "moveDialog", chatId: id(13), pinned: false, before: id(11) })
    expect(await mh.final("two")).toMatchObject({ status: "rejected", reason: "server" })
    expect(chats(mh)).toEqual([11, 13, 12])
  })

  it("is refused where the place is not there any more", async () => {
    const { mh, sent } = await boot({ 11: { order: "B" }, 12: { order: "D" } })
    mh.intent("m", { kind: "moveDialog", chatId: id(12), pinned: true, before: id(11) })
    expect(await mh.final("m")).toMatchObject({ status: "rejected", reason: "invalid" })
    expect(chats(mh)).toEqual([11, 12])
    expect(sent).toEqual([])
  })
})
