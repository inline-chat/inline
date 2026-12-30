import { describe, expect, it } from "vitest"
import { rowKey, type FolderRow, type Row, type RowKey } from "@inline/core-protocol"
import { effect } from "@inline/reactive"
import { Workspace } from "../workspace/workspace"
import { SidebarModel, type SidebarModelOptions } from "./sidebar-model"
import { chatRow, cid, dialogRow, harness, uid, upserts, userRow } from "./test-support"

/** The inbox as a tree: folders and reply threads, opened and closed. */

const folderRow = (id: number, title?: string, extra: Partial<FolderRow> = {}): FolderRow => ({ kind: "folder", id: String(id), order: "m", ...(title ? { title } : {}), ...extra })
const f = (id: number) => rowKey("folder", String(id))
const [k1, k2, k3, k4, k5] = [1, 2, 3, 4, 5].map((id) => rowKey("dialog", String(id))) as [RowKey, RowKey, RowKey, RowKey, RowKey]

/** 1; a folder with 2 and 3; 4 with its thread 5. */
const rows = (): Row[] => [
  userRow(7, "Ada"),
  folderRow(9, "Team", { emoji: "🚀" }),
  ...[1, 4].flatMap((id) => [dialogRow(id), chatRow(id, { title: `C${id}` })]),
  ...[2, 3].flatMap((id) => [dialogRow(id, { folderId: "9" }), chatRow(id, { title: `C${id}` })]),
  dialogRow(5),
  chatRow(5, { title: "Thread", parentChatId: cid(4) }),
]
const list = [k1, f(9), k2, k3, k4, k5]
const parents = { [k2]: f(9), [k3]: f(9), [k5]: k4 }

const setup = async (options: Partial<SidebarModelOptions> = {}) => {
  const h = harness()
  const workspace = new Workspace({ createId: () => "w" })
  const sidebar = new SidebarModel({ client: h.client, workspace, ...options })
  const sub = h.sub((query) => query.kind === "sidebar")
  h.endpoint.patch({ rows: upserts(...rows()), lists: [{ sub, op: "replace", keys: list }], resources: [{ sub, value: { kind: "sidebar", parents } }] })
  await h.flush()
  const open = (id: number) => workspace.open({ kind: "chat", chatId: cid(id) })
  return { ...h, workspace, sidebar, sub, open, chat: () => sidebar.selectedChatId.peek() }
}

describe("the sidebar as a tree", () => {
  it("lists every chat, shows every row, and says where each stands", async () => {
    const { sidebar } = await setup()
    expect(sidebar.items.peek()).toEqual([k1, k2, k3, k4, k5])
    expect(sidebar.rows.peek()).toEqual(list)
    expect(sidebar.node(k1).peek()).toEqual({ depth: 0 })
    expect(sidebar.node(f(9)).peek()).toEqual({ depth: 0, expanded: true })
    expect(sidebar.node(k3).peek()).toEqual({ depth: 1, parent: f(9) })
    expect(sidebar.node(k4).peek()).toEqual({ depth: 0, expanded: true })
    expect(sidebar.node(k5).peek()).toEqual({ depth: 1, parent: k4 })
    expect(sidebar.folder(f(9)).peek()).toEqual({ key: f(9), id: "9", title: "Team", emoji: "🚀", pinned: false, count: 2 })
    expect(sidebar.folder(k1).peek()).toBeUndefined()
  })

  it("names a folder that has no name yet, and gives one without chats nothing to open", async () => {
    const h = await setup()
    h.endpoint.patch({
      rows: upserts(folderRow(9), dialogRow(2), dialogRow(3)),
      lists: [{ sub: h.sub, op: "replace", keys: [k1, f(9), k4, k5, k2, k3] }],
      resources: [{ sub: h.sub, value: { kind: "sidebar", parents: { [k5]: k4 } } }],
    })
    await h.flush()
    expect(h.sidebar.folder(f(9)).peek()).toMatchObject({ title: "New Folder", count: 0 })
    expect(h.sidebar.node(f(9)).peek()).toEqual({ depth: 0 })
  })

  it("leaves out what is under a closed row, keeps that for the next start, and tells only the rows it concerns", async () => {
    const kept: [readonly RowKey[], boolean][] = []
    const { sidebar } = await setup({ onClosed: (keys, closed) => kept.push([keys, closed]) })
    let others = 0
    const stop = effect(() => void (sidebar.node(k1).get(), (others += 1)))
    sidebar.setExpanded(f(9), false)
    expect(sidebar.rows.peek()).toEqual([k1, f(9), k4, k5])
    expect(sidebar.items.peek()).toEqual([k1, k2, k3, k4, k5])
    sidebar.setExpanded(k4, false)
    expect(sidebar.rows.peek()).toEqual([k1, f(9), k4])
    sidebar.setExpanded(f(9), true)
    expect(sidebar.rows.peek()).toEqual([k1, f(9), k2, k3, k4])
    expect(kept).toEqual([[[f(9)], true], [[k4], true], [[f(9)], false]])
    expect(others).toBe(1)
    stop()
    const next = await setup({ closed: [k4] })
    expect(next.sidebar.rows.peek()).toEqual([k1, f(9), k2, k3, k4])
  })

  it("counts on a closed row the chats under it that are unread, and what waits for you there", async () => {
    const h = await setup()
    const hidden = () => h.sidebar.node(f(9)).peek()?.hidden
    h.sidebar.setExpanded(f(9), false)
    expect(hidden()).toEqual({ unread: 0, prominent: false, unreadMentionCount: 0, unreadReactionCount: 0 })
    h.endpoint.patch({ rows: upserts(dialogRow(2, { folderId: "9", unreadCount: 5 }), dialogRow(3, { folderId: "9", unreadMark: true, unreadMentionsCount: 1 })) })
    await h.flush()
    expect(hidden()).toEqual({ unread: 2, prominent: false, unreadMentionCount: 1, unreadReactionCount: 0 })
    h.endpoint.patch({ rows: upserts(dialogRow(2, { folderId: "9", unreadCount: 5, peerUserId: uid(7) })) })
    await h.flush()
    expect(hidden()).toMatchObject({ unread: 2, prominent: true })
    h.sidebar.setExpanded(f(9), true)
    expect(hidden()).toBeUndefined()
  })

  it("steps through the chats that show, past folders, and from a chat closed away on from its folder", async () => {
    const { sidebar, open, chat } = await setup({ closed: [f(9)] })
    open(1)
    expect(sidebar.selectAdjacent(1)).toBe(true)
    expect(chat()).toBe(cid(4))
    expect(sidebar.rows.peek()).not.toContain(k2)
    sidebar.selectAdjacent(-1)
    expect(chat()).toBe(cid(1))
    expect(sidebar.selectAdjacent(-1)).toBe(false)

    open(3)
    sidebar.setExpanded(f(9), false)
    sidebar.selectAdjacent(1)
    expect(chat()).toBe(cid(4))
    open(3)
    sidebar.setExpanded(f(9), false)
    sidebar.selectAdjacent(-1)
    expect(chat()).toBe(cid(1))
  })

  it("goes to an unread chat in a closed folder, which opens for it", async () => {
    const h = await setup({ closed: [f(9), k4] })
    h.endpoint.patch({ rows: upserts(dialogRow(3, { folderId: "9", unreadCount: 1, peerUserId: uid(7) })) })
    await h.flush()
    h.open(1)
    expect(h.sidebar.selectAdjacentUnread(1)).toBe(true)
    expect(h.chat()).toBe(cid(3))
    expect(h.sidebar.rows.peek()).toEqual([k1, f(9), k2, k3, k4])
  })

  it("leaves a folder closed that the person closes on the open chat", async () => {
    const { sidebar, open } = await setup()
    open(2)
    sidebar.setExpanded(f(9), false)
    expect(sidebar.rows.peek()).toEqual([k1, f(9), k4, k5])
  })

  it("opens the folder of a chat whose row comes after it was opened", async () => {
    const h = await setup({ closed: [f(9)] })
    h.open(6)
    const k6 = rowKey("dialog", "6")
    h.endpoint.patch({
      rows: upserts(dialogRow(6, { folderId: "9" }), chatRow(6)),
      lists: [{ sub: h.sub, op: "replace", keys: [k1, f(9), k2, k3, k6, k4, k5] }],
      resources: [{ sub: h.sub, value: { kind: "sidebar", parents: { ...parents, [k6]: f(9) } } }],
    })
    await h.flush()
    expect(h.sidebar.rows.peek()).toContain(k6)
  })

  it("shows a thread that is only being looked at below its chat's other threads", async () => {
    const h = await setup()
    h.endpoint.patch({ rows: upserts(dialogRow(6, { open: false }), chatRow(6, { parentChatId: cid(4) }), dialogRow(8, { open: false }), chatRow(8)) })
    await h.flush()
    h.open(6)
    const k6 = rowKey("dialog", "6")
    expect(h.sidebar.rows.peek()).toEqual([...list, k6])
    expect(h.sidebar.node(k6).peek()).toEqual({ depth: 1, parent: k4 })
    expect(h.sidebar.item(k6).peek()?.temporary).toBe(true)
    h.open(8)
    expect(h.sidebar.rows.peek()).toEqual([rowKey("dialog", "8"), ...list])
  })

  it("counts the rows of a pinned folder as pinned", async () => {
    const h = await setup()
    h.endpoint.patch({
      rows: upserts(folderRow(9, "Team", { pinnedOrder: "a" })),
      lists: [{ sub: h.sub, op: "replace", keys: [f(9), k2, k3, k1, k4, k5] }],
    })
    await h.flush()
    expect(h.sidebar.pinnedCount.peek()).toBe(3)
    h.sidebar.setExpanded(f(9), false)
    expect(h.sidebar.pinnedCount.peek()).toBe(1)
    expect(h.sidebar.folder(f(9)).peek()?.pinned).toBe(true)
    expect([k1, f(9), k2, k3, k4, k5].map((key) => h.sidebar.amongPinned(key))).toEqual([false, true, true, true, false, false])
  })

  it("offers a chat the other folders, and only where the list has folders", async () => {
    const h = await setup()
    h.endpoint.patch({
      rows: upserts(folderRow(8, "Trips")),
      lists: [{ sub: h.sub, op: "replace", keys: [f(8), ...list] }],
    })
    await h.flush()
    const choice = (key: RowKey) => {
      const folders = h.sidebar.foldersFor(key)
      return folders && [folders.current?.title, folders.others.map((folder) => folder.title)]
    }
    expect(choice(k1)).toEqual([undefined, ["Trips", "Team"]])
    expect(choice(k2)).toEqual(["Team", ["Trips"]])
    h.sidebar.setMode("all")
    expect(choice(k1)).toBeUndefined()
    h.sidebar.setMode("inbox")
    h.sidebar.setSpace("5" as never)
    expect(choice(k1)).toBeUndefined()
  })

  it("puts a chat taken out of a folder right below it, or on top of the open chats when the folder is pinned", async () => {
    const h = await setup()
    const folder = () => h.sidebar.folder(f(9)).peek()!
    expect(h.sidebar.placeOutOf(folder())).toEqual({ pinned: false, after: { folderId: "9" }, before: cid(4) })
    h.endpoint.patch({
      rows: upserts(folderRow(9, "Team", { pinnedOrder: "a" })),
      lists: [{ sub: h.sub, op: "replace", keys: [f(9), k2, k3, k1, k4, k5] }],
    })
    await h.flush()
    expect(h.sidebar.placeOutOf(folder())).toEqual({ pinned: false, before: cid(1) })
  })
})
