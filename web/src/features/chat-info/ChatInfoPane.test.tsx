// @vitest-environment happy-dom
/**
 * The chat info pane over a real `ChatInfoModel` (a scripted core): the
 * header, the participants list and the Add People picker, with no reports
 * from Solid (no untracked reads).
 */
import type { ChatRow, DialogRow, UserRow } from "@inline/core-protocol"
import { rowKey } from "@inline/core-protocol"
import { chatId as toChatId, spaceId as toSpaceId, userId as toUserId, type DialogID } from "@inline/ids"
import { computed } from "@inline/reactive"
import { mount, update, type Mounted } from "@inline/reactive/solid/testing"
import { IntentTracker } from "@inline/view/features"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createChatInfoModel, type ChatInfoModel } from "./chat-info-model"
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

const setup = async () => {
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
    copyText: () => {},
    clock: t.time,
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

  it("opens Add People with its search field", async () => {
    const { m, container } = await setup()
    update(() => m.addPeople.open())
    expect(container.querySelector('input[aria-label="Search people"]')).not.toBeNull()
    update(() => m.addPeople.close())
    expect(container.querySelector('input[aria-label="Search people"]')).toBeNull()
  })
})
