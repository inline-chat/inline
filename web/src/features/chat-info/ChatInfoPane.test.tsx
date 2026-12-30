// @vitest-environment happy-dom
/**
 * The chat info pane over a real `ChatInfoModel` (a scripted core): the
 * header, the participants list and the Add People picker, with no reports
 * from Solid (no untracked reads).
 */
import type { ChatRow, DialogRow, MessageRow, UserRow } from "@inline/core-protocol"
import { rowKey } from "@inline/core-protocol"
import { chatId as toChatId, messageId as toMessageId, spaceId as toSpaceId, userId as toUserId, type DialogID } from "@inline/ids"
import { computed, signal } from "@inline/reactive"
import { mount, update, type Mounted } from "@inline/reactive/solid/testing"
import { IntentTracker } from "@inline/view/features"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { DownloadProgress } from "../content"
import { createChatInfoModel, type ChatInfoMediaOptions, type ChatInfoModel } from "./chat-info-model"
import { ChatInfoPane } from "./ChatInfoPane"
import { testHarness, type TestHarness } from "./testing"

// StyleX is compiled by the app's build, not by Vitest: a stand-in whose classes name the styles applied.

const uid = (n: number) => toUserId(String(n))
const me = uid(1)
const users: UserRow[] = [
  { kind: "user", id: me, firstName: "Mo" },
  { kind: "user", id: uid(2), firstName: "Ada", lastName: "Lovelace", username: "ada" },
  { kind: "user", id: uid(3), firstName: "Helper", bot: true },
]
const thread: ChatRow = { kind: "chat", id: toChatId("10"), title: "Launch plan", emoji: "🚀", spaceId: toSpaceId("7") }
const dialog: DialogRow = {
  kind: "dialog",
  id: `d${thread.id}` as DialogID,
  chatId: thread.id,
  pinned: false,
  archived: false,
  open: true,
  unreadCount: 0,
  unreadMark: false,
}

let h: TestHarness | undefined
let model: ChatInfoModel | undefined
let tracker: IntentTracker | undefined
let mounted: Mounted | undefined
let reports: string[] = []

beforeEach(() => {
  reports = []
  const record = (...args: unknown[]) => void reports.push(args.map(String).join(" "))
  vi.spyOn(console, "warn").mockImplementation(record)
  vi.spyOn(console, "error").mockImplementation(record)
})

afterEach(() => {
  mounted?.unmount()
  model?.dispose()
  tracker?.dispose()
  h?.dispose()
  mounted = undefined
  model = undefined
  tracker = undefined
  h = undefined
  vi.restoreAllMocks()
  // No untracked-read or other reports from Solid.
  expect(reports).toEqual([])
})

const setup = async (media?: ChatInfoMediaOptions) => {
  h = testHarness({ me })
  const t = h
  t.core.setUsers(users)
  t.core.setChat(thread)
  t.core.setDialog(dialog)
  t.core.setParticipants(thread.id, [me, uid(2), uid(3)])
  t.client.subscribe({ kind: "sidebar", mode: "all" })
  const dialogKey = rowKey("dialog", `d${thread.id}`)
  tracker = new IntentTracker({ core: t.core.endpoint, store: t.client.store })
  model = createChatInfoModel({
    client: t.client,
    chatId: thread.id,
    viewerId: me,
    dialog: computed(() => t.client.store.rowByKey(dialogKey).get() as DialogRow | undefined),
    intents: tracker,
    onOpenProfile: () => {},
    clock: t.time,
    ...(media ? { media } : {}),
  })
  const m = model
  mounted = mount(() => <ChatInfoPane model={m} />)
  await t.flush()
  update(() => {})
  return { t, m, container: mounted.container }
}

describe("ChatInfoPane", () => {
  it("renders the header, the tabs and one row per participant", async () => {
    const { container } = await setup()
    expect(container.querySelector("h2")?.textContent).toBe("Launch plan")
    expect(container.querySelectorAll("[data-participant]").length).toBe(3)
    expect(container.textContent).toContain("Ada Lovelace")
    expect(container.textContent).toContain("You")
  })

  it("opens the space and the parent chat of a thread", async () => {
    const { m } = await setup()
    mounted?.unmount()
    const opened: string[] = []
    mounted = mount(() => (
      <ChatInfoPane
        model={m}
        place={{ space: { id: toSpaceId("7"), name: "Team" }, parent: { chatId: toChatId("4"), messageId: toMessageId("40"), title: "Plans" } }}
        onOpenSpace={(id) => opened.push(`space ${id}`)}
        onOpenParent={(id, message) => opened.push(`message ${id}/${message}`)}
      />
    ))
    const rows = [...mounted.container.querySelectorAll<HTMLElement>('[aria-label="Place"] button')]
    expect(rows.map((row) => row.textContent)).toEqual(["spaceTeam", "parent chatPlans"])
    for (const row of rows) row.click()
    expect(opened).toEqual(["space 7", "message 4/40"])
  })

  it("shows what a direct chat's person shares: about, a username that copies, an email link, and their time", async () => {
    h = testHarness({ me })
    const t = h
    const direct: ChatRow = { kind: "chat", id: toChatId("20"), title: "", peerUserId: uid(2), dialogId: "d20" as DialogID }
    const ada: UserRow = { kind: "user", id: uid(2), firstName: "Ada" }
    t.core.setUsers([ada])
    t.core.setChat(direct)
    t.client.subscribe({ kind: "sidebar", mode: "all" })
    const copied: string[] = []
    model = createChatInfoModel({
      client: t.client, chatId: direct.id, viewerId: me, dialog: computed(() => undefined), onOpenProfile: () => {}, clock: t.time,
      copyUsername: (name) => copied.push(name), timeZone: "UTC",
    })
    const m = model
    mounted = mount(() => <ChatInfoPane model={m} />)
    const { container } = mounted
    const settle = async () => {
      await t.flush()
      update(() => {})
    }
    await settle()
    // Nothing shared: no card.
    expect(container.querySelector('[aria-label="About"]')).toBeNull()
    t.core.setUsers([{ ...ada, bio: " Counts <b>things</b> ", username: "ada", email: "ada+x@example.com", timeZone: "Asia/Tokyo" }])
    await settle()
    const card = container.querySelector('[aria-label="About"]')!
    expect([...card.querySelectorAll("[dir=auto]")].map((value) => value.textContent)).toEqual(["Counts <b>things</b>", "@ada", "ada+x@example.com"])
    expect(card.querySelector("a")!.getAttribute("href")).toBe("mailto:ada%2Bx@example.com")
    update(() => card.querySelector("button")!.click())
    expect(copied).toEqual(["@ada"])
    expect(container.querySelector("header p")!.textContent).toMatch(/^Direct message · \d.*\(\+9 hr\)$/)
  })

  it("adds people from the list's first row, which gives way to the picker and takes the focus back", async () => {
    const { t, m, container } = await setup()
    const row = () => [...container.querySelectorAll("button")].find((button) => button.textContent === "Add People")
    // Not one of the list's options: it is a button above them.
    expect(row()?.closest("[role=listbox]")).toBeNull()
    update(() => row()!.click())
    await t.flush()
    update(() => {})
    expect(row()).toBeUndefined()
    const field = container.querySelector<HTMLInputElement>('input[aria-label="Search people"]')!
    expect(document.activeElement).toBe(field)
    update(() => field.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })))
    expect(m.addPeople.isOpen.peek()).toBe(false)
    expect(document.activeElement).toBe(row())
  })

  it("gives the focus to the list after the question about a removal", async () => {
    const { t, m, container } = await setup()
    t.core.setSpaceMembers(toSpaceId("7"), [{ userId: me, role: "owner" }, { userId: uid(2) }, { userId: uid(3) }])
    await t.flush()
    update(() => m.members.requestRemove(m.members.ids.peek().find((key) => m.members.canRemove(key))!))
    await t.flush()
    update(() => {})
    const alert = container.querySelector<HTMLDialogElement>('dialog[role="alertdialog"][open]')!
    update(() => [...alert.querySelectorAll("button")].find((item) => item.textContent === "Cancel")!.click())
    expect(document.activeElement?.getAttribute("role")).toBe("listbox")
  })

  it("says who is a bot under the name, and what somebody is in the space at the row's end", async () => {
    const { t, container } = await setup()
    t.core.setSpaceMembers(toSpaceId("7"), [{ userId: me, role: "owner" }, { userId: uid(2), role: "admin" }, { userId: uid(3) }])
    await t.flush()
    update(() => {})
    expect([...container.querySelectorAll("[data-participant]")].map((row) => row.lastElementChild?.textContent)).toEqual(["Owner", "Admin", "HelperBot"])
  })

  it("switches to the media and settings tabs", async () => {
    const { t, m, container } = await setup()
    update(() => m.tabsController.select("files"))
    await t.flush()
    update(() => {})
    expect(container.querySelectorAll("[data-participant]").length).toBe(0)
    update(() => m.tabsController.select("media"))
    await t.flush()
    update(() => {})
    update(() => m.tabsController.select("settings"))
    expect(container.textContent).toContain("Mark as Unread")
  })

  it("Mark as Unread keeps the focus once it has nothing left to do", async () => {
    const { t, m, container } = await setup()
    update(() => m.tabsController.select("settings"))
    const button = [...container.querySelectorAll("button")].find((one) => one.textContent === "Mark as Unread")!
    expect(button.hasAttribute("aria-disabled")).toBe(false)
    button.focus()
    update(() => button.click())
    await t.flush()
    update(() => {})
    expect(m.settings.peek().unread).toBe(true)
    expect([button.disabled, button.getAttribute("aria-disabled")]).toEqual([false, "true"])
    const sent = t.core.intents.length
    update(() => button.click())
    expect(t.core.intents.length).toBe(sent)
  })

  it("saves a file from its row, showing how far it is with Cancel in place of Download", async () => {
    const progress = signal<DownloadProgress | undefined>(undefined)
    const calls: string[] = []
    const { t, m, container } = await setup({
      sources: {} as never,
      downloads: {
        progress: () => progress.get(),
        start: (rowId) => void calls.push(`start ${rowId}`),
        cancel: (rowId) => void calls.push(`cancel ${rowId}`),
      },
    })
    const file = {
      kind: "message",
      id: `${thread.id}:4`,
      chatId: thread.id,
      messageId: "4",
      fromId: me,
      out: true,
      date: 1,
      text: "",
      state: "sent",
      media: { kind: "document", document: { id: "8", fileName: "plan.pdf", mimeType: "application/pdf", size: 5_000_000 } },
    } as unknown as MessageRow
    t.core.setChatMedia(thread.id, "files", [file], { loading: false, hasMore: false, fetched: true })
    update(() => m.tabsController.select("files"))
    await t.flush()
    update(() => {})
    const button = container.querySelector<HTMLButtonElement>('button[aria-label="Download plan.pdf"]')!
    button.click()
    update(() => progress.set({ received: 1_200_000, total: 5_000_000 }))
    expect(container.textContent).toContain("1.2 MB / 5 MB")
    expect([button.textContent, button.getAttribute("aria-label")]).toEqual(["Cancel", "Cancel download of plan.pdf"])
    button.click()
    expect(calls).toEqual([`start ${file.id}`, `cancel ${file.id}`])
  })

  it("opens Add People with its search field", async () => {
    const { m, container } = await setup()
    update(() => m.addPeople.open())
    expect(container.querySelector('input[aria-label="Search people"]')).not.toBeNull()
    update(() => m.addPeople.close())
    expect(container.querySelector('input[aria-label="Search people"]')).toBeNull()
  })
})
