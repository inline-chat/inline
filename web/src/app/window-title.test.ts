/** The browser tab's title over the real session and store client (a scripted core). */
import { chatId as toChatId, spaceId as toSpaceId, userId as toUserId } from "@inline/ids"
import type { Destination } from "@inline/view"
import { AccountSession } from "@inline/view/features"
import { afterEach, describe, expect, it } from "vitest"
import { testHarness, type TestHarness } from "../features/chat-info/testing"
import { attachWindowTitle } from "./window-title"

const me = toUserId("1")
const ada = toUserId("2")
const launch = toChatId("100")
const direct = toChatId("200")

let t: TestHarness
afterEach(() => t.dispose())

const setup = async () => {
  t = testHarness({ me })
  t.core.setChat({ kind: "chat", id: launch, title: "Launch" })
  t.core.setChat({ kind: "chat", id: direct, peerUserId: ada })
  for (const chatId of [launch, direct]) t.client.subscribe({ kind: "chat", chatId })
  // The chat's model asks for the other person of a direct message.
  t.client.subscribe({ kind: "user", userId: ada })
  const session = new AccountSession({
    userId: me,
    token: "t",
    connect: () => ({ core: t.core.endpoint, client: t.client, close: () => {} }),
    clock: t.time,
  })
  const titles: string[] = []
  const detach = attachWindowTitle(session, { setTitle: (title) => titles.push(title) })
  await t.flush()
  const open = async (destination: Destination) => {
    session.workspace.open(destination)
    await t.flush()
    return titles.at(-1)
  }
  return { titles, open, detach, session }
}

describe("the window's title", () => {
  it("names the chat of the focused pane, and what other panes show", async () => {
    const s = await setup()
    expect(s.titles).toEqual(["Inline"])
    expect(await s.open({ kind: "chat", chatId: launch })).toBe("Launch · Inline")
    expect(await s.open({ kind: "chatInfo", chatId: launch })).toBe("Launch · Inline")
    expect(await s.open({ kind: "settings" })).toBe("Settings · Inline")
    expect(await s.open({ kind: "empty" })).toBe("Inline")
  })

  it("names a person's profile and a space, by what they are until the name is here", async () => {
    const s = await setup()
    const space = toSpaceId("7")
    expect(await s.open({ kind: "user", userId: ada })).toBe("Profile · Inline")
    t.core.setUsers([{ kind: "user", id: ada, firstName: "Ada", lastName: "Lovelace" }])
    await t.flush()
    expect(s.titles.at(-1)).toBe("Ada Lovelace · Inline")
    expect(await s.open({ kind: "space", spaceId: space, page: "members" })).toBe("Space · Inline")
  })

  it("follows the pane in focus and a new name, and says it once", async () => {
    const s = await setup()
    await s.open({ kind: "chat", chatId: launch })
    const first = s.session.workspace.focusedPaneId.peek()
    s.session.workspace.open({ kind: "settings" }, { intent: "newPane" })
    await t.flush()
    expect(s.titles.at(-1)).toBe("Settings · Inline")
    s.session.workspace.focus(first)
    t.core.setChat({ kind: "chat", id: launch, title: "Launch day" })
    await t.flush()
    t.core.setChat({ kind: "chat", id: launch, title: "Launch day", emoji: "🚀" })
    await t.flush()
    expect(s.titles).toEqual(["Inline", "Launch · Inline", "Settings · Inline", "Launch · Inline", "Launch day · Inline"])
  })

  it("stays Inline while the other person, or the chat, is not known", async () => {
    const s = await setup()
    expect(await s.open({ kind: "chat", chatId: direct })).toBe("Inline")
    t.core.setUsers([{ kind: "user", id: ada, firstName: "Ada", lastName: "Lovelace" }])
    await t.flush()
    expect(s.titles.at(-1)).toBe("Ada Lovelace · Inline")
    expect(await s.open({ kind: "chat", chatId: toChatId("999") })).toBe("Inline")
  })

  it("is Inline again after signing out", async () => {
    const s = await setup()
    await s.open({ kind: "chat", chatId: launch })
    s.detach()
    expect(s.titles.at(-1)).toBe("Inline")
  })
})
