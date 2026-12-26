// @vitest-environment happy-dom
/** The sidebar follows Settings > Appearance: both controls once changed a stored value that nothing read. */
import { userId as toUserId } from "@inline/ids"
import { signal } from "@inline/reactive"
import { mount, update, type Mounted } from "@inline/reactive/solid/testing"
import { createManualClock, ToastQueue } from "@inline/ui"
import type { SidebarItemSize, UnreadBadgeStyle } from "@inline/ui/theme"
import { AccountSession } from "@inline/view/features"
import { afterEach, expect, it, vi } from "vitest"
import { testHarness, type TestHarness } from "../features/chat-info/testing"
import type { SidebarViewProps } from "../features/sidebar/SidebarView"
import type { AppServices } from "./services"
import { ShellModel } from "./shell-model"
import { SidebarColumn } from "./SidebarColumn"
import { memoryStorage } from "./test-fixtures"
import { loadable } from "./views"

const shown = vi.hoisted(() => ({ props: undefined as unknown }))
vi.mock("../features/sidebar", () => ({
  SidebarView: (props: unknown) => {
    shown.props = props
    return null
  },
}))

let h: TestHarness | undefined
let mounted: Mounted | undefined
afterEach(() => {
  mounted?.unmount()
  mounted = undefined
  h?.dispose()
  h = undefined
})

it("draws rows and unread marks as Settings says, and follows a change", () => {
  const t = (h = testHarness({ me: toUserId("1") }))
  const session = new AccountSession({
    userId: toUserId("1"),
    token: "t",
    connect: () => ({ core: t.core.endpoint, client: t.client, close: () => {} }),
    clock: t.time,
  })
  const shell = new ShellModel({
    runtime: { storage: memoryStorage(), attachShell: () => () => {} },
    session,
    toasts: new ToastQueue({ clock: createManualClock() }),
    nextFrame: (fn) => void fn(),
  })
  const sidebarItemSize = signal<SidebarItemSize>("compact")
  const unreadBadgeStyle = signal<UnreadBadgeStyle>("dot")
  const services = {
    views: { content: loadable(async () => ({})) },
    appearance: { sidebarItemSize, unreadBadgeStyle },
    update: signal({ status: "current" }),
    notificationPrompt: signal(undefined),
  } as unknown as AppServices
  mounted = mount(() => <SidebarColumn services={services} shell={shell} />)
  const view = () => {
    const props = shown.props as SidebarViewProps
    return [props.density, props.unreadStyle]
  }
  expect(view()).toEqual(["compact", "dot"])
  update(() => {
    sidebarItemSize.set("standard")
    unreadBadgeStyle.set("numbered")
  })
  expect(view()).toEqual(["standard", "count"])
})
