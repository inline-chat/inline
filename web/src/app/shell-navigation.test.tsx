// @vitest-environment happy-dom
/** Opening, leaving and focusing pages in the shell, with a real document: phone width, Escape, the strip's Back. */
import type { ComposerController } from "@inline/composer"
import { chatId, spaceId, userId as toUserId } from "@inline/ids"
import { signal } from "@inline/reactive"
import { mount, update, type Mounted } from "@inline/reactive/solid/testing"
import { createManualClock, ToastQueue } from "@inline/ui"
import { bindWorkspaceToHistory, createMemoryHistory, KeyboardDispatcher, navigationCommandIds, type Destination, type OpenIntent } from "@inline/view"
import { AccountSession } from "@inline/view/features"
import { Show } from "solid-js"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { testHarness, type TestHarness } from "../features/chat-info/testing"
import * as accountPanes from "./account-panes-chunk"
import { ChatInfoBody } from "./ChatInfoBody"
import { bindWindowKeyboard, KEPT_FORM_ATTRIBUTE } from "./focus"
import { PaneArea } from "./PaneArea"
import type { ShellHooks } from "./runtime"
import type { AppServices } from "./services"
import { SettingsPage } from "./SettingsPage"
import { ShellModel } from "./shell-model"
import { memoryStorage } from "./test-fixtures"

/** Set by a test: the chat pane throws while it is created. */
let chatBroken = false
vi.mock("../features/chat", () => ({
  ChatPane: () => {
    if (chatBroken) throw new Error("cannot draw")
    return <p>a chat</p>
  },
}))

const chat = (id: string): Destination => ({ kind: "chat", chatId: chatId(id) })
const loaded = (value: unknown) => ({ value: signal(value), error: signal(undefined), load: async () => value })

let h: TestHarness
let session: AccountSession
let shell: ShellModel
let hooks: ShellHooks | undefined
let mounted: Mounted | undefined
let unbind: () => void

beforeEach(() => {
  h = testHarness({ me: toUserId("1") })
  session = new AccountSession({
    userId: toUserId("1"),
    token: "t",
    connect: () => ({ core: h.core.endpoint, client: h.client, close: () => {} }),
    clock: h.time,
  })
  shell = new ShellModel({
    runtime: {
      storage: memoryStorage(),
      attachShell: (attached) => {
        hooks = attached
        return () => {}
      },
    },
    session,
    document,
    toasts: new ToastQueue({ clock: createManualClock() }),
    nextFrame: (fn) => void fn(),
  })
  unbind = bindWindowKeyboard(window, new KeyboardDispatcher({ registry: session.registry, platform: "mac" }))
})
afterEach(() => {
  mounted?.unmount()
  mounted = undefined
  unbind()
  shell.dispose()
  h.dispose()
  document.body.replaceChildren()
})

const services = {
  views: {
    settings: loaded({ SettingsBody: () => <main><input type="search" aria-label="Search settings" /></main> }),
    chatInfo: loaded({ ChatInfoBody: () => <p>info</p> }),
    accountPanes: loaded(accountPanes),
  },
  safeUrl: () => null,
  preferences: { sendKey: signal("enter"), spellCheck: signal(true) },
  appearance: { centeredChats: signal(false), messageStyle: signal("bubble") },
} as unknown as AppServices

const show = () => {
  // What `Shell` puts in the window.
  mounted = mount(() => (
    <Show when={shell.settingsOpen.get()} fallback={<PaneArea services={services} shell={shell} />}>
      <SettingsPage services={services} shell={shell} />
    </Show>
  ))
}
const open = (destination: Destination) => update(() => void session.workspace.open(destination))
const shown = () => session.workspace.focusedDestination.peek()
const escape = (target: EventTarget = document.body, init: KeyboardEventInit = {}) => {
  const event = new KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true, cancelable: true, ...init })
  update(() => void target.dispatchEvent(event))
  return event
}
const find = <T extends HTMLElement>(selector: string) => document.querySelector<T>(selector)!
const back = () => document.querySelector<HTMLButtonElement>('header button[aria-label="Back"]')
const type = (selector: string, text: string) =>
  update(() => {
    const field = find<HTMLInputElement>(selector)
    field.value = text
    field.dispatchEvent(new InputEvent("input", { bubbles: true }))
  })
const field = (selector: string) => find<HTMLInputElement>(selector).value

/** Who is in a new thread, above its composer. */
const peoplePill = () => find<HTMLButtonElement>('button[aria-haspopup="dialog"][aria-expanded]')

describe("a pane that cannot be shown", () => {
  it("says so, and going elsewhere in it works, also to another page of the same kind", () => {
    const reported = vi.fn()
    vi.stubGlobal("reportError", reported)
    chatBroken = true
    show()
    open(chat("5"))
    expect(document.body.textContent).toContain("This page can't be shown.")
    expect(reported).toHaveBeenCalledOnce()
    open({ kind: "settings" })
    expect(find('input[aria-label="Search settings"]')).toBeTruthy()
    open(chat("5"))
    expect(document.body.textContent).toContain("This page can't be shown.")
    chatBroken = false
    open(chat("6"))
    expect(document.body.textContent).toBe("a chat")
    vi.unstubAllGlobals()
  })
})

describe("several panes", () => {
  const closeButtons = () => Array.from(document.querySelectorAll<HTMLButtonElement>('button[aria-label="Close Pane"]'))
  const panes = () => session.workspace.panes.peek().map((pane) => pane.entries[pane.index]!.destination)

  it("each has a button that closes it; a single pane has none", () => {
    show()
    open({ kind: "createSpace" })
    expect(closeButtons()).toHaveLength(0)
    update(() => void session.workspace.open({ kind: "newThread" }, { intent: "otherPane" }))
    expect(closeButtons()).toHaveLength(2)
    update(() => closeButtons()[0]!.click())
    expect(panes()).toEqual([{ kind: "newThread" }])
    expect(closeButtons()).toHaveLength(0)
  })

  it("on a phone only the focused one shows, and the others are back in a wider window", () => {
    show()
    open({ kind: "createSpace" })
    update(() => void session.workspace.open({ kind: "newThread" }, { intent: "otherPane" }))
    expect(document.querySelectorAll("section")).toHaveLength(2)
    update(() => shell.narrow.set(true))
    expect(Array.from(document.querySelectorAll("section")).map((pane) => pane.getAttribute("aria-label"))).toEqual(["New Thread"])
    expect(panes()).toHaveLength(2)
    update(() => shell.narrow.set(false))
    expect(document.querySelectorAll("section")).toHaveLength(2)
  })
})

describe("a modal dialog", () => {
  it("keeps the app's shortcuts away from what is behind it, until it closes", () => {
    show()
    open(chat("5"))
    open(chat("6"))
    const press = () => {
      const event = new KeyboardEvent("keydown", { key: "s", code: "KeyS", metaKey: true, bubbles: true, cancelable: true })
      update(() => void document.body.dispatchEvent(event))
    }
    const dialog = document.createElement("dialog")
    dialog.setAttribute("aria-modal", "true")
    document.body.append(dialog)
    dialog.setAttribute("open", "")
    const before = shell.sidebarCollapsed.peek()
    press()
    expect(shell.sidebarCollapsed.peek()).toBe(before)
    dialog.removeAttribute("open")
    press()
    expect(shell.sidebarCollapsed.peek()).toBe(!before)
  })
})

describe("Escape on a page", () => {
  const pages: Destination[] = [
    { kind: "chatInfo", chatId: chatId("5") },
    { kind: "settings" },
    { kind: "newThread" },
    { kind: "createSpace" },
    { kind: "user", userId: toUserId("2") },
    { kind: "invite", token: "iv1_abcdef" },
    { kind: "joinSpace", handle: "acme" },
  ]
  it.each(pages.map((page) => [page.kind, page] as const))("goes back to where the user came from (%s)", (_kind, page) => {
    show()
    open(chat("5"))
    open(page)
    escape()
    expect(shown()).toEqual(chat("5"))
    // A chat is not a page Escape closes.
    escape()
    expect(shown()).toEqual(chat("5"))
  })

  it("shows the empty view when the page is the pane's first destination", () => {
    update(() => void session.workspace.replace({ kind: "settings" }))
    show()
    expect(session.workspace.canGoBack.peek()).toBe(false)
    escape()
    expect(shown()).toEqual({ kind: "empty" })
  })

  it("works from an empty field, and leaves a field with text alone", () => {
    show()
    open(chat("5"))
    open({ kind: "settings" })
    const search = find<HTMLInputElement>("input")
    search.value = "theme"
    expect(escape(search).defaultPrevented).toBe(false)
    expect(shown()).toEqual({ kind: "settings" })
    search.value = ""
    escape(search)
    expect(shown()).toEqual(chat("5"))
  })

  it("works from a field whose text was not changed", () => {
    show()
    open(chat("5"))
    open({ kind: "settings" })
    const name = document.createElement("input")
    name.defaultValue = "Sam"
    find("main").append(name)
    name.value = "Sammy"
    expect(escape(name).defaultPrevented).toBe(false)
    expect(shown()).toEqual({ kind: "settings" })
    name.value = "Sam"
    escape(name)
    expect(shown()).toEqual(chat("5"))
  })

  it("leaves a form page from a field with text, but closes what is open over it first", () => {
    show()
    open(chat("5"))
    open({ kind: "newThread" })
    update(() => peoplePill().click())
    // What is typed now is a name, not the message.
    expect(document.activeElement).toBe(find('input[type="search"]'))
    type('input[type="search"]', "sam")
    escape(find('input[type="search"]'))
    expect([shown(), document.querySelector('input[type="search"]')]).toEqual([{ kind: "newThread" }, null])
    write("Launch plan")
    escape(find('[contenteditable]'))
    expect(shown()).toEqual(chat("5"))
  })

  it("leaves a space's page alone: its invitation and group forms are only there. Its Back does leave", () => {
    show()
    open(chat("5"))
    const page: Destination = { kind: "space", spaceId: spaceId("3"), page: "members" }
    open(page)
    escape()
    expect(shown()).toEqual(page)
    update(() => back()!.click())
    expect(shown()).toEqual(chat("5"))
  })

  it("does nothing while composing, under an open dialog or after another handler", () => {
    show()
    open(chat("5"))
    open({ kind: "settings" })
    escape(find("input"), { isComposing: true })
    const dialog = document.createElement("dialog")
    dialog.setAttribute("open", "")
    document.body.append(dialog)
    escape()
    dialog.remove()
    const taken = (event: Event) => event.preventDefault()
    document.addEventListener("keydown", taken)
    escape()
    document.removeEventListener("keydown", taken)
    expect(shown()).toEqual({ kind: "settings" })
  })
})

describe("the strip's Back", () => {
  it("leads the strip of a page at desktop width and goes back, then is gone in the chat", () => {
    show()
    open(chat("5"))
    expect(back()).toBeNull()
    open({ kind: "createSpace" })
    update(() => back()!.click())
    expect(shown()).toEqual(chat("5"))
    expect(back()).toBeNull()
  })

  it("follows the sidebar toggle while the sidebar is hidden, and is the only one on a phone", () => {
    show()
    open({ kind: "createSpace" })
    update(() => shell.toggleSidebar())
    const labels = () => [...document.querySelectorAll("header button")].map((button) => button.getAttribute("aria-label"))
    expect(labels()).toEqual(["Show Sidebar", "Back"])
    update(() => shell.toggleSidebar())
    update(() => shell.narrow.set(true))
    expect(labels()).toEqual(["Back to Chats"])
  })
})

describe("focus after the tapped list goes away on a phone", () => {
  const composer = (calls: string[]) => ({ focus: () => (calls.push("composer"), true), focused: signal(false) })
  const region = (name: string) => {
    const element = document.createElement("div")
    element.dataset["focusRegion"] = name
    element.tabIndex = 0
    document.body.append(element)
    return element
  }
  const setup = () => {
    const calls: string[] = []
    const pane = session.workspace.focusedPaneId.peek()
    shell.narrow.set(true)
    session.workspace.open(chat("5"))
    shell.registerComposer(pane, composer(calls))
    const stop = shell.registerTimeline(pane, () => (calls.push("messages"), true))
    shell.registerPane(pane, () => (calls.push("pane"), true))
    return { calls, stop }
  }

  it("goes to the message list, or the pane before it is there, never the composer", () => {
    const { calls, stop } = setup()
    region("sidebar").focus()
    hooks!.restoreFocus()
    stop()
    hooks!.restoreFocus()
    expect(calls).toEqual(["messages", "pane"])
  })

  it("returns to the composer the user was typing in", () => {
    const { calls } = setup()
    region("composer").focus()
    hooks!.restoreFocus()
    expect(calls).toEqual(["composer"])
  })
})

/** New Thread's composer, the one the shell types into. */
const newThread = () => shell.activeComposer()!.composer as ComposerController
const write = (text: string) => update(() => newThread().insertText(text))
const written = () => newThread().doc.peek().text

describe("a form page that was left", () => {
  const confirm = async (created: { chatId?: ReturnType<typeof chatId>; spaceId?: ReturnType<typeof spaceId> }) => {
    const { tx } = h.core.intents.at(-1)!
    h.core.publish([{ tx, status: "confirmed", created }])
    await h.flush()
    // The message goes out once the thread is there.
    await h.flush()
    update(() => {})
  }
  const submit = async () => {
    h.core.intentMode = "hold"
    update(() => void newThread().send())
    await h.flush()
    update(() => {})
  }

  it("has its text, place and people again: Back, another chat, the phone's list", async () => {
    h.core.setUsers([{ kind: "user", id: toUserId("2"), firstName: "Dena" }])
    h.core.setDialog({ kind: "dialog", id: "20", chatId: "20", peerUserId: toUserId("2") } as never)
    show()
    open(chat("5"))
    open({ kind: "newThread" })
    write("Launch plan")
    update(() => peoplePill().click())
    type('input[type="search"]', "de")
    await h.flush()
    update(() => find('[role="option"]').click())
    expect(peoplePill().textContent).toBe("Dena")
    const leave: (() => void)[] = [
      () => back()!.click(),
      () => void session.workspace.open(chat("6")),
      () => mounted!.unmount(),
    ]
    for (const [index, go] of leave.entries()) {
      update(go)
      expect(document.querySelector('[aria-label^="Where"]')).toBeNull()
      if (index === leave.length - 1) show()
      open({ kind: "newThread" })
      expect(written()).toBe("Launch plan")
      expect(peoplePill().textContent).toBe("Dena")
    }
  })

  it("keeps Create a Space's two fields, apart from New Thread's", () => {
    show()
    open({ kind: "createSpace" })
    type('input[name="name"]', "Acme")
    type('input[name="link"]', "iv1_abc")
    open({ kind: "newThread" })
    expect(written()).toBe("")
    open({ kind: "createSpace" })
    expect(field('input[name="name"]')).toBe("Acme")
    expect(field('input[name="link"]')).toBe("iv1_abc")
  })

  it("starts from a space's page too, from its title strip, once the space is here", async () => {
    show()
    open({ kind: "space", spaceId: spaceId("3"), page: "members" })
    const start = () => document.querySelector<HTMLButtonElement>('button[aria-label="New Thread in This Space"]')
    expect(start()).toBeNull()
    h.core.setSpaces([{ kind: "space", id: spaceId("3"), name: "Acme" }])
    await h.flush()
    update(() => {})
    update(() => start()!.click())
    expect(shown()).toEqual({ kind: "newThread", spaceId: spaceId("3") })
  })

  it("is empty once the thread is made, and the pane shows the thread", async () => {
    show()
    open({ kind: "newThread" })
    write("Launch plan")
    await submit()
    expect(h.core.intentsOf("createThread")).toEqual([{ kind: "createThread", placeholderTitle: "Launch plan" }])
    await confirm({ chatId: chatId("9") })
    expect(shown()).toEqual(chat("9"))
    open({ kind: "newThread" })
    expect(written()).toBe("")
  })

  it("is what the start page shows too: New Thread there goes to its composer, and Back from the thread returns", async () => {
    show()
    expect(shown()).toEqual({ kind: "empty" })
    write("Launch plan")
    update(() => (document.activeElement as HTMLElement | null)?.blur())
    h.core.setSpaces([{ kind: "space", id: spaceId("3"), name: "Acme" }])
    // The composer hands its text over after the key.
    await new Promise((done) => setTimeout(done))
    await h.flush()
    update(() => session.sidebar.setSpace(spaceId("3")))
    update(() => session.openNewThread())
    expect([shown(), session.workspace.canGoBack.peek()]).toEqual([{ kind: "empty" }, false])
    expect(document.activeElement?.getAttribute("contenteditable")).toBe("true")
    // What is written stays with the place it was meant for.
    expect([written(), shell.newThread.where.peek()]).toEqual(["Launch plan", undefined])
    await submit()
    await confirm({ chatId: chatId("9") })
    expect(shown()).toEqual(chat("9"))
    update(() => void session.workspace.back())
    expect([shown(), written()]).toEqual([{ kind: "empty" }, ""])
  })

  it("becomes a thread in the pane it was written in, and leaves the user in the one they went on to", async () => {
    show()
    const { workspace } = session
    const [first] = workspace.panes.peek()
    update(() => void workspace.open(chat("6"), { intent: "otherPane" }))
    const other = workspace.focusedPaneId.peek()
    update(() => void workspace.focus(first!.id))
    write("Launch plan")
    await submit()
    update(() => void workspace.focus(other))
    const focused = vi.spyOn(shell, "focusComposerWhenReady")
    await confirm({ chatId: chatId("9") })
    expect([workspace.destination(first!.id), workspace.destination(other)]).toEqual([chat("9"), chat("6")])
    expect([workspace.focusedPaneId.peek(), focused.mock.calls]).toEqual([other, []])
  })

  it("takes the space the sidebar is in, on the start page as well", async () => {
    show()
    h.core.setSpaces([{ kind: "space", id: spaceId("3"), name: "Acme" }])
    await h.flush()
    update(() => session.sidebar.setSpace(spaceId("3")))
    expect(shell.newThread.where.peek()).toBe("3")
    update(() => session.sidebar.setSpace(undefined))
    expect(shell.newThread.where.peek()).toBeUndefined()
  })

  it("left while the thread is being made: the answer clears it and does not move the user", async () => {
    show()
    open(chat("5"))
    open({ kind: "newThread" })
    write("Launch plan")
    await submit()
    escape()
    expect(shown()).toEqual(chat("5"))
    await confirm({ chatId: chatId("9") })
    expect(shown()).toEqual(chat("5"))
    open({ kind: "newThread" })
    expect(written()).toBe("")
  })

  it("opens in the space it was asked for, with the text typed there kept", () => {
    show()
    open({ kind: "newThread", spaceId: spaceId("3") })
    write("Launch plan")
    open({ kind: "newThread", spaceId: spaceId("3") })
    expect(written()).toBe("Launch plan")
    // People are for Home threads only.
    expect(document.querySelector('input[type="search"]')).toBeNull()
  })
})

describe("focus in the chat a page made", () => {
  const made = async (page: Destination, go: () => void) => {
    const calls: string[] = []
    show()
    open(page)
    h.core.intentMode = "hold"
    // The core answers what the page asked it for.
    await h.flush()
    update(go)
    await h.flush()
    h.core.publish([{ tx: h.core.intents.at(-1)!.tx, status: "confirmed", created: { chatId: chatId("9") } }])
    await h.flush()
    await h.flush()
    update(() => {})
    expect(shown()).toEqual(chat("9"))
    shell.registerComposer(session.workspace.focusedPaneId.peek(), { focus: () => (calls.push("composer"), true), focused: signal(false) })
    await Promise.resolve()
    return calls
  }
  it("is its composer after New Thread", async () => {
    expect(
      await made({ kind: "newThread" }, () => {
        write("Launch plan")
        void newThread().send()
      }),
    ).toEqual(["composer"])
  })

  it("is its composer after Message on a profile", async () => {
    h.core.setUsers([{ kind: "user", id: toUserId("2"), firstName: "Dena" }])
    const message = () => [...document.querySelectorAll("button")].find((button) => button.textContent?.trim() === "Message")!.click()
    expect(await made({ kind: "user", userId: toUserId("2") }, message)).toEqual(["composer"])
    expect(h.core.intentsOf("openDirectChat")).toHaveLength(1)
  })
})

it("a person with a chat on the device opens its Chat Info, and Back returns to where they were opened from", async () => {
  h.core.setUsers([{ kind: "user", id: toUserId("2"), firstName: "Dena" }])
  h.core.setDialog({ kind: "dialog", id: "2", chatId: chatId("20"), peerUserId: toUserId("2") } as never)
  show()
  open(chat("5"))
  open({ kind: "user", userId: toUserId("2") })
  await h.flush()
  update(() => {})
  expect(shown()).toEqual({ kind: "chatInfo", chatId: chatId("20") })
  update(() => void session.workspace.back())
  expect(shown()).toEqual(chat("5"))
})

describe("focus in a chat opened from the sidebar", () => {
  const openFrom = async (via: "pointer" | "keyboard", intent: OpenIntent, narrow = false) => {
    const calls: string[] = []
    show()
    open(chat("5"))
    update(() => {
      shell.narrow.set(narrow)
      session.workspace.open(chat("6"), { intent })
      shell.openedFromSidebar({ intent, via })
    })
    const pane = session.workspace.focusedPaneId.peek()
    shell.registerComposer(pane, { focus: () => (calls.push(shown().kind), true), focused: signal(false) })
    await Promise.resolve()
    return calls
  }
  it("is its composer after a click, in this pane or a new one", async () => {
    expect(await openFrom("pointer", "here")).toEqual(["chat"])
    mounted?.unmount()
    expect(await openFrom("pointer", "newPane")).toEqual(["chat"])
  })
  it("stays in the list after the keyboard, on a phone, and when the chat opened in a tab of its own", async () => {
    expect(await openFrom("keyboard", "here")).toEqual([])
    mounted?.unmount()
    expect(await openFrom("pointer", "here", true)).toEqual([])
    mounted?.unmount()
    expect(await openFrom("pointer", "newTab")).toEqual([])
  })
})

describe("a form the app could not send", () => {
  const button = (text: string) => [...document.querySelectorAll("button")].find((item) => item.textContent?.trim() === text)!
  it.each([
    ["createSpace", "Create Space", "name"],
  ] as const)("puts the cursor in its first field when that is empty (%s)", async (kind, submit, name) => {
    show()
    open({ kind })
    await h.flush()
    button(submit).focus()
    update(() => button(submit).click())
    await h.flush()
    expect(document.querySelector("[role=alert]")?.textContent).toBeTruthy()
    await vi.waitFor(() => expect(document.activeElement).toBe(find(`input[name="${name}"]`)))
  })

  it("gives the cursor back after the server refused it", async () => {
    show()
    open({ kind: "createSpace" })
    type('input[name="name"]', "Acme")
    h.core.intentMode = "hold"
    button("Create Space").focus()
    update(() => button("Create Space").click())
    await h.flush()
    h.core.publish([{ tx: h.core.intents.at(-1)!.tx, status: "rejected", message: "That name is taken." }])
    await h.flush()
    update(() => {})
    await h.flush()
    expect(document.querySelector("[role=alert]")?.textContent).toBeTruthy()
    await vi.waitFor(() => expect(document.activeElement).toBe(find('input[name="name"]')))
  })
})

it("an invite whose address was cut short says that it is not valid, and joins nothing", () => {
  show()
  open({ kind: "invite", token: "iv1_short" })
  expect(document.body.textContent).toContain("This invite is invalid, expired, or unavailable.")
  expect(document.body.textContent).not.toContain("Join Space")
})

describe("focus after leaving a page", () => {
  const leaveTo = async (narrow: boolean) => {
    const calls: string[] = []
    show()
    open(chat("5"))
    open({ kind: "createSpace" })
    update(() => shell.narrow.set(narrow))
    escape()
    shell.registerComposer(session.workspace.focusedPaneId.peek(), { focus: () => (calls.push("composer"), true), focused: signal(false) })
    await Promise.resolve()
    return calls
  }
  it("is the chat's composer on desktop", async () => {
    expect(await leaveTo(false)).toEqual(["composer"])
  })
  it("is never the composer on a phone", async () => {
    expect(await leaveTo(true)).toEqual([])
  })
})

describe("Chat Info's tab", () => {
  const info = { views: { chatInfo: loaded({ ChatInfoBody }) } } as unknown as AppServices
  const tab = () => document.querySelector('[role="tab"][aria-selected="true"]')?.textContent
  beforeEach(() => {
    h.core.setChat({ kind: "chat", id: chatId("5"), title: "Ops" })
    mounted = mount(() => <PaneArea services={info} shell={shell} />)
  })

  it("is the address's as that changes while the page stays: by a menu's item, Back and Forward", async () => {
    open(chat("5"))
    open({ kind: "chatInfo", chatId: chatId("5") })
    await h.flush()
    update(() => {})
    expect(tab()).toBe("Members")
    open({ kind: "chatInfo", chatId: chatId("5"), tab: "edit" })
    expect(tab()).toBe("Edit")
    update(() => session.workspace.back())
    expect(tab()).toBe("Members")
    update(() => session.workspace.forward())
    expect(tab()).toBe("Edit")
    // Leaving is not a change of tab.
    open(chat("6"))
    expect(shown()).toEqual(chat("6"))
  })
})

describe("Rename Thread", () => {
  const info = { views: { chatInfo: loaded({ ChatInfoBody }) } } as unknown as AppServices
  const title = () => find<HTMLInputElement>('input[name="title"]')
  const tab = () => document.querySelector('[role="tab"][aria-selected="true"]')?.textContent
  /** Then the core answers what chat info asked it for. */
  const rename = async () => {
    update(() => session.actions.renameThread(chatId("5")))
    await h.flush()
    update(() => {})
  }

  beforeEach(() => {
    h.core.setChat({ kind: "chat", id: chatId("5"), title: "Ops" })
  })

  it("opens chat info at Edit with the title selected, also when chat info is already there", async () => {
    mounted = mount(() => <PaneArea services={info} shell={shell} />)
    open(chat("5"))
    await rename()
    expect(shown()).toEqual({ kind: "chatInfo", chatId: chatId("5"), tab: "edit" })
    expect(tab()).toBe("Edit")
    expect(document.activeElement).toBe(title())
    expect([title().value, title().selectionStart, title().selectionEnd]).toEqual(["Ops", 0, 3])

    update(() => find<HTMLElement>('[role="tab"]').click())
    expect(tab()).toBe("Members")
    await rename()
    expect(tab()).toBe("Edit")
    expect(document.activeElement).toBe(title())
  })

  it("adds no page to go back through when chat info is already there", async () => {
    mounted = mount(() => <PaneArea services={info} shell={shell} />)
    open(chat("5"))
    open({ kind: "chatInfo", chatId: chatId("5") })
    const before = session.workspace.panes.peek()[0]!.entries.length
    await rename()
    expect(shown()).toEqual({ kind: "chatInfo", chatId: chatId("5"), tab: "edit" })
    expect(session.workspace.panes.peek()[0]!.entries).toHaveLength(before)
  })

  it("Escape does not take the page away with a new title that was not saved", async () => {
    h.core.setChat({ kind: "chat", id: chatId("5"), title: "Ops", emoji: "🚢" })
    mounted = mount(() => <PaneArea services={info} shell={shell} />)
    open(chat("5"))
    await rename()
    type('input[name="title"]', "Shipping")
    escape(title())
    expect([shown().kind, title().value]).toEqual(["chatInfo", "Shipping"])
    // From elsewhere on the page too: a button, another tab.
    escape(document.querySelector<HTMLElement>('button[type="submit"]')!)
    expect(shown().kind).toBe("chatInfo")
    type('input[name="title"]', "Ops")
    // As it came: nothing would be lost.
    escape(title())
    expect(shown().kind).toBe("chat")
  })

  it("keeps a half-typed title while another tab shows", async () => {
    mounted = mount(() => <PaneArea services={info} shell={shell} />)
    open(chat("5"))
    await rename()
    type('input[name="title"]', "Shipping")
    const tabs = () => [...document.querySelectorAll<HTMLElement>('[role="tab"]')]
    update(() => tabs()[0]!.click())
    expect(document.querySelector('input[name="title"]')).toBeNull()
    update(() => tabs().at(-1)!.click())
    expect(title().value).toBe("Shipping")
  })

  it("does not take focus when chat info opens for something else later", async () => {
    // Chat info's code has not arrived yet: the rename is still waiting for its field when the user leaves.
    await rename()
    open(chat("6"))
    mounted = mount(() => <PaneArea services={info} shell={shell} />)
    open({ kind: "chatInfo", chatId: chatId("5") })
    expect(tab()).toBe("Members")
    expect(shell.renaming.peek()).toBeUndefined()
  })
})

describe("Settings", () => {
  const settings = (page?: "data" | "privacy"): Destination => (page ? { kind: "settings", page } : { kind: "settings" })
  const kinds = () => session.workspace.panes.peek().map((pane) => pane.entries[pane.index]!.destination.kind)

  it("takes the place of every pane, and leaving it shows them again", () => {
    show()
    open(chat("5"))
    update(() => void session.workspace.open({ kind: "newThread" }, { intent: "otherPane" }))
    open(settings())
    expect(find('input[aria-label="Search settings"]')).toBeTruthy()
    expect(document.querySelectorAll("section")).toHaveLength(0)
    escape()
    expect(kinds()).toEqual(["chat", "newThread"])
    expect(document.querySelectorAll("section")).toHaveLength(2)
  })

  it("is left as a whole, however many of its pages were opened", () => {
    show()
    open(chat("5"))
    open(settings())
    open(settings("data"))
    open(settings("privacy"))
    escape()
    expect(shown()).toEqual(chat("5"))
  })

  it("stays at its page for a second Settings command, and has no sidebar to toggle", () => {
    show()
    open(chat("5"))
    open(settings("data"))
    update(() => void session.registry.run(navigationCommandIds.settings))
    expect(shown()).toEqual(settings("data"))
    const before = shell.sidebarCollapsed.peek()
    update(() => shell.toggleSidebar())
    expect(shell.sidebarCollapsed.peek()).toBe(before)
  })

  it("Escape leaves it from a field of the profile, which keeps what was typed, but not from another form", () => {
    show()
    open(chat("5"))
    open(settings("data"))
    const form = document.createElement("form")
    form.innerHTML = '<input name="firstName">'
    find("main").append(form)
    const name = form.querySelector("input")!
    name.value = "Sam"
    escape(name)
    expect(shown()).toEqual(settings("data"))
    form.setAttribute(KEPT_FORM_ATTRIBUTE, "")
    escape(name)
    expect(shown()).toEqual(chat("5"))
  })

  it("offers no pane to close while it covers them", () => {
    show()
    open(chat("5"))
    update(() => void session.workspace.open(chat("6"), { intent: "otherPane" }))
    open(settings())
    update(() => void session.registry.run(navigationCommandIds.closePane))
    expect(session.workspace.panes.peek()).toHaveLength(2)
    escape()
    update(() => void session.registry.run(navigationCommandIds.closePane))
    expect(session.workspace.panes.peek()).toHaveLength(1)
  })

  it("is never left beside a chat", () => {
    show()
    open(chat("5"))
    open(settings())
    update(() => void session.workspace.open(chat("6"), { intent: "otherPane" }))
    expect(kinds()).not.toContain("settings")
    expect(shown()).toEqual(chat("6"))
  })

  it("goes back on a phone to the list or the chat it was opened from", () => {
    update(() => shell.narrow.set(true))
    show()
    open(chat("5"))
    open(settings())
    escape()
    expect(shown()).toEqual(chat("5"))
    update(() => shell.toggleSidebar())
    open(settings())
    escape()
    expect(shell.narrowShowsList.peek()).toBe(true)
  })
})

describe("the phone's list, chat and Back", () => {
  let width: { matches: boolean; change(): void }
  /** The window as opened at `address`: the browser's history, and a shell for a phone or not. */
  const openAt = (address: string, phone = true, history = createMemoryHistory(address), memory?: unknown) => {
    const binding = bindWorkspaceToHistory(session.workspace, history, { memory: { read: () => memory, write: (value) => (memory = value) } })
    session.setHistory(binding)
    shell.dispose()
    const listeners = new Set<() => void>()
    width = { matches: phone, change: () => update(() => listeners.forEach((listener) => listener())) }
    vi.stubGlobal("matchMedia", () => ({
      get matches() {
        return width.matches
      },
      addEventListener: (_: string, listener: () => void) => listeners.add(listener),
      removeEventListener: (_: string, listener: () => void) => listeners.delete(listener),
    }))
    shell = new ShellModel({
      runtime: { storage: memoryStorage(), attachShell: (attached) => ((hooks = attached), () => {}) },
      session,
      document,
      toasts: new ToastQueue({ clock: createManualClock() }),
      nextFrame: (fn) => void fn(),
    })
    return { history, paths: () => history.entries().map((entry) => entry.path), memory: () => memory, binding }
  }
  const arrow = () => update(() => shell.toggleSidebar())
  const list = () => shell.narrowShowsList.peek()
  afterEach(() => vi.unstubAllGlobals())

  it("the arrow and the browser's Back do the same: the list is a place of its own", () => {
    const { history, paths } = openAt("/")
    expect(list()).toBe(true)
    open(chat("5"))
    arrow()
    expect([list(), history.current().path, history.index()]).toEqual([true, "/", 0])
    open(chat("6"))
    expect(list()).toBe(false)
    history.back()
    expect([list(), shown(), paths()]).toEqual([true, { kind: "empty" }, ["/", "/c/6"]])
  })

  it("a chat opened by its address has the list under it once, also after a reload", () => {
    const { history, paths, memory, binding } = openAt("/c/5")
    expect([shown(), paths(), history.index()]).toEqual([chat("5"), ["/", "/c/5"], 1])
    binding.dispose()
    const again = openAt("/c/5", true, history, memory())
    expect(again.paths()).toEqual(["/", "/c/5"])
    history.back()
    expect(list()).toBe(true)
  })

  it("a window that becomes narrow has the list under its chat, one time however often it turns", () => {
    const { paths } = openAt("/c/5", false)
    open(chat("6"))
    for (const matches of [true, false, true]) {
      width.matches = matches
      width.change()
    }
    expect([shown(), paths()]).toEqual([chat("6"), ["/c/5", "/", "/c/6"]])
    arrow()
    expect(list()).toBe(true)
  })

  it("a window opened wide at a chat has the list under it once it is narrow: a phone turned upright", () => {
    const { history, paths } = openAt("/c/5", false)
    expect(paths()).toEqual(["/c/5"])
    for (const matches of [true, false, true]) {
      width.matches = matches
      width.change()
    }
    expect([shown(), paths()]).toEqual([chat("5"), ["/", "/c/5"]])
    history.back()
    expect(list()).toBe(true)
  })

  it("a window that becomes narrow over Settings or Chat Info keeps the chat they were opened from", () => {
    const { paths } = openAt("/c/5", false)
    open(chat("6"))
    open({ kind: "settings" })
    width.matches = true
    width.change()
    expect(paths()).toEqual(["/c/5", "/c/6", "/", "/c/6", "/settings"])
    update(() => shell.leavePage())
    expect(shown()).toEqual(chat("6"))
    arrow()
    expect(list()).toBe(true)
  })

  it("the arrow of a thread, a profile or Chat Info goes to the chat it was opened from, over places in one chat", () => {
    const { history } = openAt("/")
    const toList = () => shell.backShowsList.peek()
    open(chat("5"))
    expect(toList()).toBe(true)
    open({ kind: "thread", parentChatId: chatId("5"), threadId: chatId("6") })
    open({ kind: "message", chatId: chatId("6"), messageId: "3" as never })
    expect(toList()).toBe(false)
    arrow()
    expect(shown()).toEqual(chat("5"))
    open({ kind: "chatInfo", chatId: chatId("5") })
    arrow()
    expect([shown(), history.index()]).toEqual([chat("5"), 1])
    arrow()
    expect([list(), history.index()]).toEqual([true, 0])
  })

  it("a pane beside another is closed by the arrow, which shows the other", () => {
    openAt("/c/5")
    update(() => void session.workspace.open(chat("6"), { intent: "newPane" }))
    arrow()
    expect([shown(), session.workspace.panes.peek()].map((value) => (Array.isArray(value) ? value.length : value))).toEqual([chat("5"), 1])
  })
})
