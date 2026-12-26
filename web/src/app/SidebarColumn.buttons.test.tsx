// @vitest-environment happy-dom
/** The sidebar's own buttons, and a page's Back, over the real shell: what each press opens. */
import { chatId, spaceId, userId } from "@inline/ids"
import { signal } from "@inline/reactive"
import { mount, update, type Mounted } from "@inline/reactive/solid/testing"
import { createManualClock, loadMenuKit, ToastQueue } from "@inline/ui"
import { AccountSession } from "@inline/view/features"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { testHarness, type TestHarness } from "../features/chat-info/testing"
import type { SidebarViewProps } from "../features/sidebar/SidebarView"
import type { AppServices } from "./services"
import { ShellModel } from "./shell-model"
import { PageBack, SidebarColumn } from "./SidebarColumn"
import { memoryStorage, microtasks } from "./test-fixtures"
import { button, press, watchConsole } from "./test-view"

const list = vi.hoisted(() => ({ props: undefined as unknown }))
vi.mock("../features/sidebar", () => ({
  SidebarView: (props: unknown) => {
    list.props = props
    return null
  },
}))

let h: TestHarness
let session: AccountSession
let shell: ShellModel
let mounted: Mounted | undefined
let watched: ReturnType<typeof watchConsole>
const openSearch = vi.fn()
const asksNotifications = signal(false)
const requestPermission = vi.fn()
const sidebarItemSize = signal<"compact" | "standard">("compact")

beforeEach(async () => {
  watched = watchConsole()
  // The menus' code comes on the first press; here it is there already.
  await loadMenuKit()
  openSearch.mockReset()
  requestPermission.mockReset()
  asksNotifications.set(false)
  sidebarItemSize.set("compact")
  h = testHarness({ me: userId("1") })
  session = new AccountSession({
    userId: userId("1"),
    token: "t",
    connect: () => ({ core: h.core.endpoint, client: h.client, close: () => {} }),
    clock: h.time,
  })
  const spaces = signal([{ spaceId: spaceId("7"), title: "Team" }])
  shell = new ShellModel({
    runtime: { storage: memoryStorage(), attachShell: () => () => {} },
    session,
    toasts: new ToastQueue({ clock: createManualClock() }),
    nextFrame: (fn) => void fn(),
    quickSearch: async () => () => ({ open: openSearch, dispose: () => {}, local: { spaces, chats: signal([]) } }) as never,
  })
  await shell.loadQuickSearch()
  const services = {
    appearance: { sidebarItemSize, unreadBadgeStyle: signal("dot"), setSidebarItemSize: (size: "compact" | "standard") => sidebarItemSize.set(size) },
    update: signal({ status: "current" }),
    views: { content: { value: signal(undefined) } },
    notificationPrompt: signal({ showPrompt: asksNotifications, permission: signal("default"), requestPermission }),
  } as unknown as AppServices
  mounted = mount(() => <SidebarColumn services={services} shell={shell} />)
})
afterEach(() => {
  mounted?.unmount()
  mounted = undefined
  shell.dispose()
  h.dispose()
  document.body.replaceChildren()
  watched.check()
})

const shown = () => session.workspace.focusedDestination.peek()
/** Opens the menu `name` is the button of, and picks `item`. */
const pick = async (name: string, item: string) => {
  press(name)
  await vi.waitFor(() => {
    update(() => {})
    button(item)
  })
  press(item)
  await microtasks()
}

it("Search opens Quick Search", () => {
  press("Search")
  expect(openSearch).toHaveBeenCalledOnce()
})

it("Settings and Notifications open their pages, once the browser was asked about notifications", () => {
  press("Settings")
  expect(shown()).toEqual({ kind: "settings" })
  press("Notifications")
  expect(shown()).toEqual({ kind: "settings", page: "notifications" })
  session.workspace.open({ kind: "newThread" })
  update(() => asksNotifications.set(true))
  press("Turn On Notifications")
  expect(requestPermission).toHaveBeenCalledOnce()
  expect(shown()).toEqual({ kind: "newThread" })
})

it("New has a thread, a message, each space and a new space", async () => {
  await pick("New", "New Thread")
  expect(shown()).toEqual({ kind: "newThread" })
  await pick("New", "New Message…")
  expect(openSearch).toHaveBeenCalledOnce()
  await pick("New", "Team…")
  expect(shown()).toEqual({ kind: "space", spaceId: spaceId("7"), page: "members" })
  await pick("New", "Create or Join a Space")
  expect(shown()).toEqual({ kind: "createSpace" })
})

it("the title's menu changes the list and the rows' size", async () => {
  const title = () => document.querySelector<HTMLElement>('nav button[aria-haspopup="menu"]')!.textContent!.trim()
  const before = title()
  expect(session.sidebar.mode.peek()).toBe("inbox")
  await pick(before, "Archive")
  expect(session.sidebar.mode.peek()).toBe("archived")
  expect(title()).toBe("Archive")
  await pick("Archive", "Rows with Previews")
  expect(sidebarItemSize.peek()).toBe("standard")
  expect((list.props as SidebarViewProps).density).toBe("standard")
})

it("Hide Sidebar hides it, and the same button shows it again", () => {
  press("Hide Sidebar")
  expect(shell.sidebarCollapsed.peek()).toBe(true)
  press("Show Sidebar")
  expect(shell.sidebarCollapsed.peek()).toBe(false)
})

it("a page's Back leaves the page it is on, also from the pane beside it", () => {
  mounted!.unmount()
  const { workspace } = session
  workspace.open({ kind: "chat", chatId: chatId("5") })
  workspace.open({ kind: "settings" })
  const page = workspace.focusedPaneId.peek()
  workspace.open({ kind: "chat", chatId: chatId("6") }, { intent: "newPane" })
  workspace.open({ kind: "createSpace" })
  expect(workspace.focusedPaneId.peek()).not.toBe(page)
  mounted = mount(() => <PageBack shell={shell} paneId={page} />)
  press("Back")
  const kinds = workspace.panes.peek().map((pane) => pane.entries[pane.index]?.destination)
  expect(kinds).toEqual([{ kind: "chat", chatId: "5" }, { kind: "createSpace" }])
})
