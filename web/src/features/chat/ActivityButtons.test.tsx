// @vitest-environment happy-dom
/** "@" and "♥" as the message list shows them: named with their counts, gone at none, and nothing left behind with the chat. */
import type { ChatRow, DialogRow } from "@inline/core-protocol"
import { chatId as toChatId, dialogId as toDialogId, userId as toUserId, type MessageID } from "@inline/ids"
import { mount, type Mounted } from "@inline/reactive/solid/testing"
import { AccountSession } from "@inline/view/features"
import { flush } from "solid-js"
import { afterEach, describe, expect, it } from "vitest"
import { testHarness, type TestHarness } from "../chat-info/testing"
import { ActivityButtons } from "./ActivityButtons"
import type { OpenChat } from "./chat-pane-model"

// StyleX is compiled by the app's build, not by Vitest: a stand-in whose classes name the styles applied.

const me = toUserId("1")
const thread: ChatRow = { kind: "chat", id: toChatId("100"), title: "Launch", dialogId: toDialogId("5") }
const dialog = (mentions: number, reactions: number): DialogRow =>
  ({ kind: "dialog", id: toDialogId("5"), chatId: thread.id, unreadCount: 0, unreadMark: false, pinned: false, archived: false, open: true, unreadMentionsCount: mentions, unreadReactionsCount: reactions }) as DialogRow

let h: TestHarness | undefined
let mounted: Mounted | undefined
afterEach(() => {
  mounted?.unmount()
  mounted = undefined
  h?.dispose()
  h = undefined
})

const settle = async (t: TestHarness) => {
  for (let i = 0; i < 4; i++) {
    await t.flush()
    for (let j = 0; j < 10; j++) await Promise.resolve()
  }
  flush()
}

describe("ActivityButtons", () => {
  it("shows a button for each kind there is, with its count, until there is none", async () => {
    h = testHarness({ me })
    const t = h
    // The list of messages never comes: the server's counts are what there is.
    t.core.intentMode = "hold"
    t.core.setChat(thread)
    t.core.setDialog(dialog(2, 1))
    t.client.subscribe({ kind: "sidebar", mode: "all" })
    const session = new AccountSession({
      userId: me,
      token: "t",
      connect: () => ({ core: t.core.endpoint, client: t.client, close: () => {} }),
      clock: t.time,
    })
    const jumps: MessageID[] = []
    const chat = { chatId: thread.id, timeline: { jumpToMessage: (id: MessageID) => void jumps.push(id) } } as unknown as OpenChat
    await settle(t)
    const view = mount(() => (
      <div data-focus-region="timeline">
        <ActivityButtons session={session} chat={chat} />
      </div>
    ))
    mounted = view
    await settle(t)
    const labels = () => [...view.container.querySelectorAll("button")].map((button) => button.getAttribute("aria-label"))
    expect(labels()).toEqual(["2 unread mentions", "1 unread reaction"])

    t.core.setDialog(dialog(1, 0))
    await settle(t)
    expect(labels()).toEqual(["1 unread mention"])
    t.core.setDialog(dialog(0, 0))
    await settle(t)
    expect(labels()).toEqual([])
  })
})
