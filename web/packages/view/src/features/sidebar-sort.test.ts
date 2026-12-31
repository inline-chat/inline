import { describe, expect, it } from "vitest"
import { rowKey, type FolderRow, type RowKey } from "@inline/core-protocol"
import { Workspace } from "../workspace/workspace"
import { HOLD_ORDER_MS, SidebarModel, type SidebarModelOptions } from "./sidebar-model"
import { chatRow, cid, dialogRow, harness, upserts } from "./test-support"

/** The open chats by recent activity, and how that order stays while the list is in use. */

const k = (id: number) => rowKey("dialog", String(id))
const folder: FolderRow = { kind: "folder", id: "9", title: "Team", order: "m" }
const f = rowKey("folder", "9")

const setup = async (options: Partial<SidebarModelOptions> = {}) => {
  const h = harness()
  const workspace = new Workspace({ createId: () => "w" })
  const sidebar = new SidebarModel({ client: h.client, workspace, sort: "activity", clock: h.time, ...options })
  const list = async (keys: readonly RowKey[], parents: Record<RowKey, RowKey> = {}) => {
    const sub = h.sub((query) => query.kind === "sidebar")
    h.endpoint.patch({ lists: [{ sub, op: "replace", keys: [...keys] }], resources: [{ sub, value: { kind: "sidebar", parents } }] })
    await h.flush()
  }
  h.endpoint.patch({ rows: upserts(folder, ...[1, 2, 3, 4, 5].flatMap((id) => [dialogRow(id, { pinned: id === 1 }), chatRow(id, { title: `C${id}` })])) })
  await list([k(1), k(2), k(3), k(4)])
  return { ...h, sidebar, workspace, list, order: () => sidebar.rows.peek().map((key) => key.replace("dialog:", "").replace("folder:", "F")).join(" ") }
}

describe("the sidebar by recent activity", () => {
  it("asks the core for that order, of the open chats alone, and holds the list until it answers", async () => {
    const { sidebar, endpoint, list, order } = await setup({ sort: "opened" })
    const asked = () => endpoint.commands("subscribe").at(-1)!.query
    expect(sidebar.byActivity.peek()).toBe(false)
    sidebar.setSort("activity")
    expect(asked()).toEqual({ kind: "sidebar", mode: "inbox", sort: "activity" })
    await list([k(1), k(4), k(3), k(2)])
    expect(order()).toBe("1 4 3 2")
    expect(sidebar.byActivity.peek()).toBe(true)
    sidebar.setMode("all")
    expect(asked()).toEqual({ kind: "sidebar", mode: "all" })
  })

  it("keeps its order while the pointer is over it, then settles", async () => {
    const { sidebar, list, order, time } = await setup()
    sidebar.holdOrder()
    await list([k(1), k(4), k(2), k(3)])
    expect(order()).toBe("1 2 3 4")
    time.advance(HOLD_ORDER_MS)
    expect(order()).toBe("1 4 2 3")
    // The pointer left.
    sidebar.holdOrder()
    await list([k(1), k(3), k(4), k(2)])
    expect(order()).toBe("1 4 2 3")
    sidebar.settleOrder()
    expect(order()).toBe("1 3 4 2")
  })

  it("lets chats come and go meanwhile, and puts pinned chats and folders where they are", async () => {
    const { sidebar, list, order, endpoint, flush } = await setup()
    sidebar.holdOrder(Infinity)
    await list([k(5), k(4), k(2), k(3)].toSpliced(0, 0, k(1)))
    expect(order()).toBe("1 5 2 3 4")
    await list([k(1), f, k(4), k(3), k(5)], { [k(5)]: k(3) })
    expect(order()).toBe("1 F9 3 5 4")
    endpoint.patch({ rows: upserts(dialogRow(4, { pinned: true })) })
    await flush()
    await list([k(4), k(1), f, k(3), k(5)], { [k(5)]: k(3) })
    expect(order()).toBe("4 1 F9 3 5")
  })

  it("steps through each chat once, though messages arrive on the way", async () => {
    const { sidebar, workspace, list } = await setup()
    workspace.open({ kind: "chat", chatId: cid(2) })
    sidebar.selectAdjacent(1)
    expect(sidebar.selectedChatId.peek()).toBe(cid(3))
    await list([k(1), k(3), k(4), k(2)])
    sidebar.selectAdjacent(1)
    expect(sidebar.selectedChatId.peek()).toBe(cid(4))
  })

  it("never holds an order that does not follow the messages", async () => {
    const { sidebar, list, order } = await setup({ sort: "opened" })
    sidebar.holdOrder(Infinity)
    await list([k(1), k(4), k(2), k(3)])
    expect(order()).toBe("1 4 2 3")
  })
})
