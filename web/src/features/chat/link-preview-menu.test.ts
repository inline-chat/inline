// @vitest-environment happy-dom
/** What a link preview's own menu offers, for which message and viewer. */
import { rowKeyOf, type ChatRow, type MemberRole, type MessageRow, type UrlPreviewAttachment } from "@inline/core-protocol"
import { chatId as toChatId, spaceId as toSpaceId, userId as toUserId } from "@inline/ids"
import { computed, effect } from "@inline/reactive"
import { message } from "@inline/reactive/testing"
import type { MenuEntry } from "@inline/ui"
import { AccountSession } from "@inline/view/features"
import { afterEach, expect, it, vi } from "vitest"
import { testHarness } from "../chat-info/testing"
import { LinkPreviewMenu } from "./link-preview-menu"

const me = toUserId("1")
const chatId = toChatId("100")
const spaceId = toSpaceId("9")
const photo = { id: "5", sizes: [{ type: "f", width: 800, height: 600, size: 1, cdnUrl: "https://example.com/a.png" }] } as never

const stops: (() => void)[] = []
afterEach(() => {
  for (const stop of stops.splice(0).reverse()) stop()
})

const setup = async (preview: Partial<UrlPreviewAttachment>, options: { row?: Partial<MessageRow>; chat?: Partial<ChatRow>; role?: MemberRole; late?: boolean } = {}) => {
  const t = testHarness({ me })
  t.core.setChat({ kind: "chat", id: chatId, title: "Launch", spaceId, ...options.chat })
  if (options.role) t.core.setSpaceMembers(spaceId, [{ userId: me, role: options.role }])
  t.client.subscribe({ kind: "chat", chatId })
  const session = new AccountSession({
    userId: me,
    token: "t",
    connect: () => ({ core: t.core.endpoint, client: t.client, close: () => {} }),
    clock: t.time,
  })
  const attachments = [{ kind: "urlPreview", id: "70", url: "https://www.Example.com/post?a=1", title: "Example", ...preview }] as never
  const row: MessageRow = { ...message(100, 2, "https://example.com", { fromId: me, out: true }), attachments, ...options.row }
  t.core.scripted.patch({ rows: [{ op: "upsert", row, key: rowKeyOf(row) }] as never })
  await t.flush()
  const [openExternal, copy, openMedia] = [vi.fn(), vi.fn(), vi.fn()]
  const menu = new LinkPreviewMenu({ session, openExternal, copy, openMedia })
  if (!options.late) menu.followRole(row.id)
  await t.flush()
  const open = () => computed(() => menu.entries(row.id, "preview:70"))
  const entries = open()
  // As the open menu reads it.
  const stop = effect(() => void entries.get())
  await t.flush()
  stops.push(() => {
    stop()
    menu.dispose()
    session.dispose()
    t.dispose()
  })
  const labels = (of = entries) => of.peek().map((entry: MenuEntry) => (entry.type === "separator" ? "-" : entry.label))
  const choose = (id: string) => {
    const entry = entries.peek().find((each) => each.id === id)
    if (entry?.type === "item") entry.onSelect?.()
  }
  return { t, menu, row, open, labels, choose, openExternal, copy, openMedia, intents: () => t.core.intents.map(({ intent }) => intent) }
}

it("opens and copies the link, and removes the card from a message of one's own", async () => {
  const s = await setup({}, { role: "member" })
  expect(s.labels()).toEqual(["Open Link", "Copy Link", "-", "Remove"])
  s.choose("openLink")
  expect(s.openExternal).toHaveBeenCalledWith("https://www.example.com/post?a=1")
  s.choose("copyLink")
  expect(s.copy).toHaveBeenCalledWith("https://www.example.com/post?a=1", "Link copied")
  s.choose("remove")
  await s.t.flush()
  expect(s.intents()).toEqual([{ kind: "removeLinkPreview", chatId, messageId: s.row.messageId, attachmentId: "70" }])
})

it("shows a picture larger, and not the still of a video", async () => {
  const other = { fromId: toUserId("2"), out: false }
  const image = await setup({ photo }, { row: other })
  expect(image.labels()).toEqual(["Open Link", "Copy Link", "-", "View Image"])
  image.choose("viewImage")
  expect(image.openMedia).toHaveBeenCalledWith({ rowId: image.row.id, key: "preview:70:media", kind: "image", photo, video: undefined })
  expect((await setup({ photo, mediaType: "video" }, { row: other })).labels()).toEqual(["Open Link", "Copy Link"])
})

it("lets the space's admins turn a site's previews off, in its threads", async () => {
  const other = { fromId: toUserId("2"), out: false }
  const admin = await setup({}, { row: other, role: "admin" })
  expect(admin.labels()).toEqual(["Open Link", "Copy Link", "-", "Never Show Previews for www.example.com"])
  admin.choose("exclude")
  await admin.t.flush()
  expect(admin.intents()).toEqual([{ kind: "excludeLinkPreviews", spaceId, host: "www.example.com", chatId, messageId: admin.row.messageId }])
  const none = ["Open Link", "Copy Link"]
  expect((await setup({}, { row: other, role: "member" })).labels()).toEqual(none)
  expect((await setup({}, { row: other, role: "owner", chat: { spaceId: undefined } as never })).labels()).toEqual(none)
  expect((await setup({ url: "https://example.com:8080/a" }, { row: other, role: "owner" })).labels()).toEqual(none)
})

it("keeps its entries in their places when the viewer's role comes while it is open", async () => {
  const s = await setup({}, { role: "admin", late: true })
  const without = ["Open Link", "Copy Link", "-", "Remove"]
  expect(s.labels()).toEqual(without)
  s.menu.followRole(s.row.id)
  await s.t.flush()
  expect(s.labels()).toEqual(without)
  expect(s.labels(s.open())).toEqual(["Open Link", "Copy Link", "-", "Never Show Previews for www.example.com", "-", "Remove"])
})

it("leaves a message being sent without what needs the server", async () => {
  expect((await setup({}, { role: "admin", row: { state: "sending" } })).labels()).toEqual(["Open Link", "Copy Link"])
})

it("leaves a preview without a safe link to the message's menu", async () => {
  expect((await setup({ url: "javascript:alert(1)" })).labels()).toEqual([])
})
