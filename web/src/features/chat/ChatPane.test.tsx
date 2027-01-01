// @vitest-environment happy-dom
/**
 * The chat pane mounted over the real session, store client and pane model
 * (a scripted core): it follows the pane's destination, and a switch to
 * another chat in the same pane builds the new chat's view and disposes the
 * old one's (its subscriptions end).
 */
import { type MessageRow, rowKeyOf } from "@inline/core-protocol"
import type { ChatRow, QueryDescriptor, ResourceValue, UserRow, WindowResource } from "@inline/core-protocol"
import { chatId as toChatId, userId as toUserId, type ChatID, type MessageID } from "@inline/ids"
import { signal, type ReadSignal } from "@inline/reactive"
import { mount, update, type Mounted } from "@inline/reactive/solid/testing"
import { createManualClock, ToastQueue } from "@inline/ui"
import { AccountSession } from "@inline/view/features"
import { flush } from "solid-js"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { AppServices } from "../../app/services"
import { ShellModel } from "../../app/shell-model"
import { memoryStorage } from "../../app/test-fixtures"
import { UnsavedWork } from "../../app/unsaved-work"
import { testHarness, type TestHarness } from "../chat-info/testing"
import { ChatPane } from "./ChatPane"
import type { OpenChat } from "./chat-pane-model"

// StyleX is compiled by the app's build, not by Vitest: a stand-in whose classes name the styles applied.

const me = toUserId("1")
const uid = (n: number) => toUserId(String(n))
const cid = (n: number) => toChatId(String(n))

const users: UserRow[] = [{ kind: "user", id: uid(2), firstName: "Ada", lastName: "Lovelace", username: "ada" }]
const thread: ChatRow = { kind: "chat", id: cid(100), title: "Launch" }
const direct: ChatRow = { kind: "chat", id: cid(200), peerUserId: uid(2) }

/** A chunk that never loads (the pane works without its lazy parts). */
const idle = () => ({ value: signal(undefined) as ReadSignal<undefined>, error: signal(undefined), load: async () => undefined })

const flushAll = async (h: TestHarness) => {
  for (let i = 0; i < 4; i++) {
    await h.flush()
    for (let j = 0; j < 10; j++) await Promise.resolve()
  }
  flush()
}

/** The live subscriptions of a kind (subscribed and not unsubscribed). */
const live = (h: TestHarness, kind: QueryDescriptor["kind"]): QueryDescriptor[] => {
  const subs = new Map<unknown, QueryDescriptor>()
  for (const command of h.core.scripted.posted) {
    if (command.kind === "subscribe") subs.set(command.sub, command.query)
    if (command.kind === "unsubscribe") subs.delete(command.sub)
  }
  return [...subs.values()].filter((query) => query.kind === kind)
}

let h: TestHarness | undefined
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
  mounted = undefined
  h?.dispose()
  h = undefined
  vi.restoreAllMocks()
  // No untracked-read or other reports from Solid.
  expect(reports).toEqual([])
})

const setup = async () => {
  h = testHarness({ me })
  const t = h
  t.core.setUsers(users)
  for (const chat of [thread, direct]) {
    t.core.setChat(chat)
    t.client.subscribe({ kind: "chat", chatId: chat.id })
  }
  const session = new AccountSession({
    userId: me,
    token: "t",
    connect: () => ({ core: t.core.endpoint, client: t.client, close: () => {} }),
    clock: t.time,
  })
  const paneId = session.workspace.focusedPaneId.peek()
  const unsaved = new UnsavedWork()
  const shell = new ShellModel({
    runtime: { storage: memoryStorage(), attachShell: (hooks) => (hooks.unsaved ? unsaved.register(hooks.unsaved) : () => {}) },
    session,
    toasts: new ToastQueue({ clock: createManualClock() }),
    nextFrame: (fn) => void fn(),
  })
  const openChats = new Map<string, unknown>()
  const centeredChats = signal(true)
  const messageStyle = signal<"bubble" | "minimal">("bubble")
  const services = {
    appearance: { centeredChats, messageStyle },
    runtime: {
      metrics: { chatSwitchStarted: () => {}, markAfterPaint: () => {}, chatSwitchPainted: () => {}, stage: () => {} },
      unsavedWork: new UnsavedWork(),
      openChats,
      app: { keyboard: { platform: "mac" } },
    },
    views: { mediaViewer: idle() },
    preferences: {
      spellCheck: signal(true),
      sendKey: signal("enter"),
      replyThreadsInSidePane: signal(false),
      agentControls: signal(true),
    },
    timeZone: "UTC",
    timelineClock: { now: () => t.time.now(), setTimeout: () => () => {} },
    frames: { request: () => () => {} },
    parseAppLink: () => undefined,
    openExternal: () => {},
    copyText: async () => true,
    safeUrl: (url: string) => url,
  } as unknown as AppServices
  await flushAll(t)
  mounted = mount(() => <ChatPane services={services} shell={shell} paneId={paneId} />)
  const open = async (chatId: ChatID) => {
    session.workspace.open({ kind: "chat", chatId })
    await flushAll(t)
  }
  return { h: t, session, unsaved, open, openChats, centeredChats, messageStyle, container: mounted.container }
}

const title = (container: HTMLElement) => container.querySelector("h1")?.textContent?.trim()

describe("ChatPane", () => {
  it("shows the pane's chat and swaps the chat's view in the same pane", async () => {
    const s = await setup()
    expect(title(s.container)).toBeUndefined()
    await s.open(thread.id)
    expect(title(s.container)).toBe("Launch")
    expect(s.container.querySelectorAll("[data-timeline-scroller]").length).toBe(1)
    // The thread's toolbar asked for its roster.
    expect(live(s.h, "chatParticipants")).toEqual([{ kind: "chatParticipants", chatId: thread.id }])
    await s.open(direct.id)
    expect(title(s.container)).toBe("Ada Lovelace")
    expect(s.container.querySelectorAll("[data-timeline-scroller]").length).toBe(1)
    // The thread's view is gone. Its people stay with its resident chat, so coming back shows them in the first frame.
    expect([...s.openChats.values()].length).toBe(1)
    expect(live(s.h, "chatParticipants")).toHaveLength(1)
    await s.open(thread.id)
    expect(live(s.h, "chatParticipants")).toEqual([{ kind: "chatParticipants", chatId: thread.id }])
  })

  it("asks for a message by the chat's kind, as the Mac does", async () => {
    const s = await setup()
    const field = () => s.container.querySelector("[contenteditable]")?.getAttribute("aria-placeholder")
    await s.open(thread.id)
    expect(field()).toBe("Message")
    await s.open(direct.id)
    expect(field()).toBe("Message Ada")
    s.h.core.setChat({ ...thread, parentChatId: direct.id, parentMessageId: "3" as MessageID })
    await s.open(thread.id)
    expect(field()).toBe("Reply")
  })

  it("says whose bot it is where the composer was, while the account may not message it", async () => {
    const s = await setup()
    const row = (over: Partial<UserRow>) => ({ kind: "user", id: direct.peerUserId!, firstName: "Codex", bot: true, ...over }) as UserRow
    const user = async (...rows: UserRow[]) => {
      s.h.core.scripted.patch({ rows: rows.map((row) => ({ op: "upsert", row })) })
      await flushAll(s.h)
    }
    const field = () => s.container.querySelector("[contenteditable]")
    const says = () => s.container.querySelector(".composerInset [role=status]")?.textContent
    const ask = () => [...s.container.querySelectorAll("button")].find((button) => button.textContent?.startsWith("Message "))
    await s.open(direct.id)
    await user(row({}))
    expect(field()).not.toBeNull()
    await user(row({ noAccess: { ownerUserId: uid(9) } }))
    expect(field()).toBeNull()
    expect(says()).toBe("Codex hasn’t been shared with you")
    expect(ask()).toBeUndefined()
    await user(row({ noAccess: { ownerUserId: uid(9) } }), { kind: "user", id: uid(9), firstName: "Bea", lastName: "Holm" })
    expect(says()).toBe("Bea hasn’t shared Codex with you")
    await user(row({ noAccess: { deleted: true } }))
    expect(says()).toBe("Codex was deleted")
    expect(ask()).toBeUndefined()
    // Access is back, and so is the composer.
    await user(row({}))
    expect(says()).toBeUndefined()
    expect(field()).not.toBeNull()
    await user(row({ noAccess: { ownerUserId: uid(9) } }))
    ask()!.click()
    expect(s.h.core.scripted.posted).toContainEqual(expect.objectContaining({ kind: "intent", intent: { kind: "openDirectChat", userId: "9" } }))
  })

  it("has the pin in the messages' column, with an x for one and a list for several", async () => {
    const s = await setup()
    const pinned = (n: number, text: string): MessageRow => ({
      kind: "message",
      id: `${thread.id}:${n}`,
      chatId: thread.id,
      messageId: String(n) as MessageID,
      fromId: uid(2),
      out: false,
      date: n,
      text,
      state: "sent",
    })
    const button = (label: string) => s.container.querySelector<HTMLElement>(`button[aria-label="${label}"]`)
    s.h.core.setChat({ ...thread, pinnedMessageIds: ["5" as MessageID] })
    await s.open(thread.id)
    // On its way: the second line is empty, and does not say the first one again.
    const bar = () => button("Unpin")?.parentElement ?? button("Pinned Messages")?.parentElement
    expect(bar()?.querySelector("button")?.textContent).toBe("Pinned Message")
    s.h.core.scripted.patch({ rows: [pinned(5, "Press kit"), pinned(3, "Agenda"), users[0]!].map((row) => ({ op: "upsert" as const, row })) })
    await flushAll(s.h)
    expect(bar()?.querySelector("button")?.textContent).toBe("Pinned MessagePress kit")
    expect(bar()?.parentElement?.className).toContain("insetCentered")
    button("Unpin")!.click()
    await flushAll(s.h)
    expect(s.h.core.intents.at(-1)?.intent).toEqual({ kind: "pinMessage", chatId: thread.id, messageId: "5", unpin: true })

    s.h.core.setChat({ ...thread, pinnedMessageIds: ["5" as MessageID, "3" as MessageID] })
    await flushAll(s.h)
    expect(button("Unpin")).toBeNull()
    button("Pinned Messages")!.click()
    await flushAll(s.h)
    const items = () => [...document.querySelectorAll('[role^="menuitem"]')].map((item) => item.textContent)
    expect(items().slice(0, 2)).toEqual(["Ada: Press kit", "Ada: Agenda"])
  })

  it("goes to a linked message again when the same link is opened again", async () => {
    const s = await setup()
    await s.open(thread.id)
    // The core answers the chat's window: until then the open itself goes to the message.
    const window = s.h.core.scripted.posted.find((command) => command.kind === "subscribe" && command.query.kind === "chatWindow")
    if (window?.kind !== "subscribe") throw new Error("no window")
    const value: ResourceValue = { kind: "window", hasOlder: false, hasNewer: false, atLatest: true, loading: "none" }
    s.h.core.scripted.patch({ resources: [{ sub: window.sub, value }] })
    await flushAll(s.h)
    const jump = vi.spyOn(([...s.openChats.values()][0] as OpenChat).timeline, "jumpToMessage")
    const link = { kind: "message", chatId: thread.id, messageId: "12" as MessageID } as const
    s.session.workspace.open(link)
    s.session.workspace.open(link)
    await flushAll(s.h)
    expect(jump).toHaveBeenCalledTimes(2)
  })

  it("shows a chat the account cannot reach as a private thread, until it can", async () => {
    const s = await setup()
    const text = () => s.container.textContent ?? ""
    const composer = () => s.container.querySelector(".composerInset")
    await s.open(thread.id)
    expect(composer()).not.toBeNull()
    const window = s.h.core.scripted.posted.find((command) => command.kind === "subscribe" && command.query.kind === "chatWindow")
    if (window?.kind !== "subscribe") throw new Error("no window")
    const answer = async (value: Partial<WindowResource>) => {
      s.h.core.scripted.patch({
        resources: [{ sub: window.sub, value: { kind: "window", hasOlder: false, hasNewer: false, atLatest: true, loading: "none", ...value } }],
      })
      await flushAll(s.h)
    }
    await answer({ noAccess: true })
    expect(title(s.container)).toBe("Private Thread")
    expect(text()).toContain("You don't have access to this thread.")
    // Nothing that acts on the chat is left.
    expect(composer()).toBeNull()
    expect(s.container.querySelector("[data-timeline-scroller]")).toBeNull()

    const check = [...s.container.querySelectorAll("button")].find((button) => button.textContent === "Check Again")!
    const asked = () => s.h.core.ensures.length
    const before = asked()
    check.click()
    expect(asked()).toBe(before + 1)
    await answer({ noAccess: true, loading: "initial" })
    expect(check.getAttribute("aria-busy")).toBe("true")
    check.click()
    expect(asked()).toBe(before + 1)

    await answer({})
    expect(title(s.container)).toBe("Launch")
    expect(composer()).not.toBeNull()
    expect(s.container.querySelectorAll("[data-timeline-scroller]").length).toBe(1)
  })

  it("keeps what is typed in a bot's form while another chat is open, until its message is deleted", async () => {
    const s = await setup()
    await s.open(thread.id)
    const window = s.h.core.scripted.posted.find((command) => command.kind === "subscribe" && command.query.kind === "chatWindow")
    if (window?.kind !== "subscribe") throw new Error("no window")
    const text = "Notes"
    const label = { offset: 0, length: 5 }
    const message: MessageRow = {
      kind: "message",
      id: `${thread.id}:5`,
      chatId: thread.id,
      messageId: "5" as MessageID,
      fromId: uid(2),
      out: false,
      date: 1,
      text,
      state: "sent",
      blocks: [{ kind: "form", formId: "f", closed: false, fields: [{ fieldId: "n", label, required: true, input: { kind: "text", style: "singleLine" } }] }],
    }
    const value: ResourceValue = { kind: "window", hasOlder: false, hasNewer: false, atLatest: true, loading: "none" }
    s.h.core.scripted.patch({
      rows: [{ op: "upsert", row: message }],
      lists: [{ sub: window.sub, op: "replace", keys: [rowKeyOf(message)] }],
      resources: [{ sub: window.sub, value }],
    })
    await flushAll(s.h)
    const field = () => s.container.querySelector<HTMLInputElement>("form input[type='text']")!
    expect(s.unsaved.has()).toBe(false)
    update(() => {
      field().value = "Ship on Monday"
      field().dispatchEvent(new Event("input", { bubbles: true }))
    })
    await s.open(direct.id)
    expect(field()).toBeNull()
    expect(s.unsaved.has()).toBe(true)
    await s.open(thread.id)
    expect(field().value).toBe("Ship on Monday")

    s.h.core.scripted.patch({
      rows: [{ op: "remove", kind: "message", id: message.id }],
      lists: [{ sub: window.sub, op: "replace", keys: [] }],
    })
    await flushAll(s.h)
    expect(field()).toBeNull()
    expect(s.unsaved.has()).toBe(false)
  })

  it("draws the open chat again in the message style that is picked", async () => {
    const s = await setup()
    await s.open(thread.id)
    const window = s.h.core.scripted.posted.find((command) => command.kind === "subscribe" && command.query.kind === "chatWindow")
    if (window?.kind !== "subscribe") throw new Error("no window")
    const message: MessageRow = { kind: "message", id: `${thread.id}:5`, chatId: thread.id, messageId: "5" as MessageID, fromId: uid(2), out: false, date: 1, text: "Hi", state: "sent" }
    s.h.core.scripted.patch({
      rows: [{ op: "upsert", row: message }],
      lists: [{ sub: window.sub, op: "replace", keys: [rowKeyOf(message)] }],
      resources: [{ sub: window.sub, value: { kind: "window", hasOlder: false, hasNewer: false, atLatest: true, loading: "none" } }],
    })
    await flushAll(s.h)
    const drawn = () => ["bubble", "gutter"].filter((name) => s.container.querySelector(`[data-message-row] .${name}`) !== null)
    expect(drawn()).toEqual(["bubble"])
    update(() => s.messageStyle.set("minimal"))
    expect(drawn()).toEqual(["gutter"])
    update(() => s.messageStyle.set("bubble"))
    expect(drawn()).toEqual(["bubble"])
  })

  it("keeps the messages and the composer in one column while Centered Chats is on", async () => {
    const s = await setup()
    await s.open(thread.id)
    const column = () => [
      s.container.querySelector("[data-timeline-scroller]")!.parentElement!.classList.contains("centered"),
      s.container.querySelector(".composerInset")!.classList.contains("composerCentered"),
    ]
    expect(column()).toEqual([true, true])
    update(() => s.centeredChats.set(false))
    expect(column()).toEqual([false, false])
  })
})
