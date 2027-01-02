// @vitest-environment happy-dom
/** The account panes in a real document, over a scripted core: what a press sends, what is asked first, and where the focus goes. */
import type { ChatRow, Intent, UserGroupRow, UserRow } from "@inline/core-protocol"
import { chatId, spaceId, userId, type ChatID } from "@inline/ids"
import { signal } from "@inline/reactive"
import { mount, update, type Mounted } from "@inline/reactive/solid/testing"
import { userAvatarSeed } from "@inline/chat-ui"
import { AccountSession } from "@inline/view/features"
import type { JSX } from "@solidjs/web"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { testHarness, type TestHarness } from "../chat-info/testing"
import { createEmojiServices } from "../emoji"
import { BotList, DeviceList, ProfileDraft, ThreadDraft } from "./form-model"
import { NotificationModePicker } from "./AccountControls"
import { BotsSection, OtherDevices, ProfileEditor, SpacePane, ThreadSettings, UserPane } from "./AccountPanes"

/** What the avatars drawn so far took their colours from. */
const avatarSeeds = vi.hoisted((): string[] => [])
vi.mock("../../../packages/ui/src/avatar/avatar", async (load) => {
  const avatar = await load<typeof import("../../../packages/ui/src/avatar/avatar")>()
  return { ...avatar, avatarStyle: (seed: string) => (avatarSeeds.push(seed), avatar.avatarStyle(seed)) }
})

const me = userId("1")
const ada = userId("2")
const team = spaceId("7")
const emoji = createEmojiServices()

let h: TestHarness
let session: AccountSession
let mounted: Mounted | undefined
let reports: string[]

beforeEach(() => {
  reports = []
  const record = (...args: unknown[]) => void reports.push(args.map(String).join(" "))
  vi.spyOn(console, "warn").mockImplementation(record)
  vi.spyOn(console, "error").mockImplementation(record)
  h = testHarness({ me })
  h.core.setUsers([
    { kind: "user", id: me, firstName: "Mo" },
    { kind: "user", id: ada, firstName: "Ada", username: "ada" },
  ])
  h.core.setSpaces([{ kind: "space", id: team, name: "Team" }])
  session = new AccountSession({
    userId: me,
    token: "t",
    connect: () => ({ core: h.core.endpoint, client: h.client, close: () => {} }),
    clock: h.time,
  })
  h.core.intentMode = "hold"
})
afterEach(() => {
  mounted?.unmount()
  mounted = undefined
  h.dispose()
  document.body.replaceChildren()
  vi.restoreAllMocks()
  // No untracked-read or other reports from Solid.
  expect(reports).toEqual([])
})

/** Settings' lists, which are there before their page. */
let lists: { dispose(): void }[] = []
const kept = <T extends { dispose(): void }>(list: T) => {
  lists.push(list)
  return list
}
const bots = () => kept(new BotList(session))
const devices = () => kept(new DeviceList(session))
afterEach(() => {
  for (const list of lists.splice(0)) list.dispose()
})

const settle = async () => {
  await h.flush()
  update(() => {})
}
const show = async (view: () => JSX.Element) => {
  mounted = mount(view)
  await settle()
}
/** Not one of an alert that is closed. */
const button = (text: string, root: ParentNode = document) => {
  const found = [...root.querySelectorAll("button")].find((item) => item.textContent?.trim() === text && !item.closest("dialog:not([open])"))
  if (!found) throw new Error(`No button "${text}"`)
  return found
}
const has = (text: string) => [...document.querySelectorAll("button")].some((item) => item.textContent?.trim() === text)
const alert = () => document.querySelector<HTMLDialogElement>('dialog[role="alertdialog"][open]')
const press = async (element: HTMLElement) => {
  update(() => element.click())
  await settle()
}
/** A row's ⋯. */
const more = (name: string) => document.querySelector<HTMLButtonElement>(`button[aria-label="Actions for ${name}"]`)
/** Picks an item of a row's ⋯ menu. */
const pick = async (name: string, label: string) => {
  more(name)!.focus()
  await press(more(name)!)
  const item = await vi.waitFor(() => {
    update(() => {})
    const found = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((row) => row.textContent?.trim() === label)
    if (!found) throw new Error(`No item "${label}"`)
    return found
  })
  await press(item)
}
const sent = <K extends Intent["kind"]>(kind: K) => h.core.intentsOf(kind)
/** The core's answer to the last thing asked of it. */
const answer = async (result: { status: "confirmed"; [key: string]: unknown } | { status: "rejected"; reason: "server"; message?: string }) => {
  h.core.publish([{ tx: h.core.intents.at(-1)!.tx, ...result } as never])
  await settle()
}

const input = (name: string) => document.querySelector<HTMLInputElement>(`input[name="${name}"]`)!
const type = (name: string, text: string) =>
  update(() => {
    input(name).value = text
    input(name).dispatchEvent(new InputEvent("input", { bubbles: true }))
  })
const click = async (text: string) => {
  button(text).focus()
  await press(button(text))
}

describe("a thread's settings", () => {
  const id = chatId("10")
  const renaming = signal<ChatID | undefined>(undefined)
  const deleted: string[] = []
  const open = async (chat: Partial<ChatRow> = {}) => {
    deleted.length = 0
    const row: ChatRow = { kind: "chat", id, title: "Launch week", createdBy: me, ...chat }
    h.core.setChat(row)
    session.client.subscribe({ kind: "chat", chatId: id })
    const draft = new ThreadDraft(session, id)
    await show(() => <ThreadSettings session={session} chatId={id} draft={draft} renaming={renaming} emoji={emoji} onDeleted={(text) => deleted.push(text)} />)
    return draft
  }

  it("saves a title or icon only when there is something to save, and says Saved until the next change", async () => {
    const draft = await open({ emoji: "🚀" })
    const title = () => document.querySelector<HTMLInputElement>('input[name="title"]')!
    const type = (text: string) =>
      update(() => {
        title().value = text
        title().dispatchEvent(new InputEvent("input", { bubbles: true }))
      })
    expect(button("Save").disabled).toBe(true)
    type("  ")
    expect(button("Save").disabled).toBe(true)
    type("Launch day")
    expect(button("Save").disabled).toBe(false)
    await press(button("Save"))
    expect(sent("updateChatInfo")).toEqual([{ kind: "updateChatInfo", chatId: id, title: "Launch day", emoji: "🚀" }])
    h.core.setChat({ kind: "chat", id, title: "Launch day", emoji: "🚀", createdBy: me })
    await answer({ status: "confirmed" })
    await settle()
    expect(document.querySelector('[role="status"]')?.textContent).toContain("Saved")
    expect(button("Save").disabled).toBe(true)
    expect(draft.unsaved).toBe(false)
    update(() => draft.setEmoji(""))
    // What keeps Escape from leaving the page: a picked icon has no field.
    expect(draft.unsaved).toBe(true)
    expect(document.querySelector('[role="status"]')).toBeNull()
    await press(button("Save"))
    expect(sent("updateChatInfo").at(-1)).toMatchObject({ title: "Launch day", emoji: "" })
  })

  it("keeps a half-typed title when somebody else renames the thread, and follows the rest", async () => {
    const draft = await open({ emoji: "🚀" })
    update(() => draft.setTitle("Launch d"))
    h.core.setChat({ kind: "chat", id, title: "Liftoff", emoji: "🎈", createdBy: me })
    await settle()
    expect(document.querySelector<HTMLInputElement>('input[name="title"]')!.value).toBe("Launch d")
    expect(draft.emoji.peek()).toBe("🎈")
  })

  it("deletes the thread only after the alert, however fast its button is pressed", async () => {
    await open()
    update(() => {
      button("Delete Chat…").click()
      button("Delete Chat…").click()
    })
    await settle()
    expect(sent("deleteChat")).toEqual([])
    expect(alert()?.textContent).toContain("Delete “Launch week” for everyone?")
    expect(document.activeElement?.textContent?.trim()).toBe("Cancel")
    // The second press of a double click does not answer it either.
    button("Delete", alert()!).dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 2 }))
    await settle()
    expect(sent("deleteChat")).toEqual([])
    await press(button("Delete", alert()!))
    expect(sent("deleteChat")).toEqual([{ kind: "deleteChat", chatId: id }])
    await answer({ status: "confirmed" })
    expect(deleted).toEqual(["Chat deleted"])
  })

  it("offers Delete Chat only to who may delete it: its creator and the space's admins", async () => {
    h.core.setSpaceMembers(team, [{ userId: me, role: "member" }, { userId: ada, role: "owner" }])
    await open({ createdBy: ada, spaceId: team, isPublic: true })
    expect(has("Delete Chat…")).toBe(false)
    h.core.setSpaceMembers(team, [{ userId: me, role: "admin" }, { userId: ada, role: "owner" }])
    await settle()
    expect(has("Delete Chat…")).toBe(true)
  })

  it("holds the icon and the place while they are saved, without disabling them, which would drop the focus", async () => {
    const draft = await open({ spaceId: team, isPublic: false })
    const place = () => document.querySelector<HTMLSelectElement>('select[name="space"]')!
    const icon = () => document.querySelector<HTMLButtonElement>('button[aria-label="Thread icon"]')!
    const state = (element: HTMLSelectElement | HTMLButtonElement) => [element.disabled, element.getAttribute("aria-disabled")]
    expect([state(place()), state(icon())]).toEqual([[false, null], [false, null]])
    place().focus()
    await press(button("Move"))
    expect(state(place())).toEqual([false, "true"])
    update(() => draft.setTitle("Launch day"))
    await press(button("Save"))
    expect(state(icon())).toEqual([false, "true"])
  })

  it("makes a thread public only after the alert, which stays to say why it could not", async () => {
    await open({ spaceId: team, isPublic: false })
    update(() => {
      button("Make Public…").click()
      button("Make Public…").click()
    })
    await settle()
    expect(sent("setChatVisibility")).toEqual([])
    expect(alert()?.textContent).toContain("Everyone in this space will be able to read and join it.")
    await press(button("Make Public", alert()!))
    expect(sent("setChatVisibility")).toEqual([{ kind: "setChatVisibility", chatId: id, isPublic: true }])
    await answer({ status: "rejected", reason: "server", message: "Not now." })
    expect(alert()?.querySelector('[role="alert"]')?.textContent).toBe("Not now.")
  })
})

describe("a space's page", () => {
  const open = async (mine: "owner" | "admin" | "member" = "owner") => {
    h.core.setSpaceMembers(team, [{ userId: me, role: mine }, { userId: ada }])
    await show(() => <SpacePane session={session} spaceId={team} />)
  }

  it("offers invitations only to its admins, whom alone the server lets invite", async () => {
    await open("member")
    expect(document.querySelector("header")?.textContent).toBe("TTeam2 members")
    expect(has("Invite People")).toBe(false)
    h.core.setSpaceMembers(team, [{ userId: me, role: "admin" }, { userId: ada }])
    await settle()
    expect(has("Invite People")).toBe(true)
  })

  it("invites from the members' first row, which opens the link and an email field in place", async () => {
    await open()
    expect(sent("spaceInviteLink")).toEqual([])
    await press(button("Invite People"))
    expect(button("Invite People").getAttribute("aria-expanded")).toBe("true")
    expect(document.activeElement).toBe(input("email"))
    // The link is asked for at once, and one is made only when that is pressed.
    expect(sent("spaceInviteLink")).toEqual([{ kind: "spaceInviteLink", spaceId: team }])
    await answer({ status: "confirmed" })
    expect(document.body.textContent).toContain("This space has no invite link.")
    await press(button("Create Link"))
    expect(sent("spaceInviteLink").at(-1)).toEqual({ kind: "spaceInviteLink", spaceId: team, create: true })
    await answer({ status: "confirmed", link: "https://inline.chat/invite/abc123" })
    expect(document.querySelector("code")?.textContent).toBe("https://inline.chat/invite/abc123")
    type("email", "bo@example.com")
    await press(button("Send Invitation"))
    expect(sent("inviteToSpace")).toEqual([{ kind: "inviteToSpace", spaceId: team, email: "bo@example.com" }])
    await answer({ status: "confirmed" })
    expect(document.body.textContent).toContain("Invited: bo@example.com")
    // Closed and opened again, it has the link it got.
    await press(button("Invite People"))
    expect(document.querySelector('input[name="email"]')).toBeNull()
    await press(button("Invite People"))
    expect(document.querySelector("code")).not.toBeNull()
    expect(sent("spaceInviteLink")).toHaveLength(2)
  })

  it("keeps the members' place while they are on their way", async () => {
    h.core.setSpaceMembers(team, [], { complete: false, loading: true })
    await show(() => <SpacePane session={session} spaceId={team} />)
    expect(document.querySelector("header")?.textContent).toBe("TTeam")
    expect(document.querySelector('[aria-label="Members"] [role="status"]')?.textContent).toBe("Loading members…")
    expect(has("Leave Space…")).toBe(false)
  })

  it("lists the owner and the admins first", async () => {
    h.core.setUsers([{ kind: "user", id: userId("3"), firstName: "Bo" }])
    h.core.setSpaceMembers(team, [{ userId: me, role: "member" }, { userId: ada, role: "admin" }, { userId: userId("3"), role: "owner" }])
    await show(() => <SpacePane session={session} spaceId={team} />)
    expect([...document.querySelectorAll("li")].map((row) => row.textContent)).toEqual(["BBoOwner", "AAda@adaAdmin", "MMoYou"])
  })

  it("asks before it removes somebody, in an alert that gives the focus back and says what went wrong", async () => {
    await open()
    await pick("Ada", "Remove from Space…")
    expect(alert()?.textContent).toContain("Remove Ada?")
    expect(document.activeElement?.textContent?.trim()).toBe("Cancel")
    await press(button("Cancel", alert()!))
    expect(alert()).toBeNull()
    expect(document.activeElement).toBe(more("Ada"))
    await pick("Ada", "Block and Remove…")
    await press(button("Block and Remove", alert()!))
    expect(sent("removeMember")).toEqual([{ kind: "removeMember", spaceId: team, userId: ada, block: true }])
    await answer({ status: "rejected", reason: "server", message: "Not now." })
    expect(alert()?.querySelector('[role="alert"]')?.textContent).toBe("Not now.")
  })

  it("leaves only after the alert, however fast its button is pressed", async () => {
    await open("member")
    update(() => {
      button("Leave Space…").click()
      button("Leave Space…").click()
    })
    await settle()
    expect(sent("leaveSpace")).toEqual([])
    expect(alert()?.textContent).toContain("Leave Space?You will lose access to Team and its chats.")
    expect(document.activeElement?.textContent?.trim()).toBe("Cancel")
    await press(button("Leave", alert()!))
    expect(sent("leaveSpace")).toEqual([{ kind: "leaveSpace", spaceId: team }])
    await answer({ status: "rejected", reason: "server", message: "Not now." })
    expect(alert()?.querySelector('[role="alert"]')?.textContent).toBe("Not now.")
  })

  it("deletes a space only once the word is typed, and forgets the word", async () => {
    await open()
    await press(button("Delete Space…"))
    const field = () => alert()!.querySelector("input")!
    const type = (text: string) =>
      update(() => {
        field().value = text
        field().dispatchEvent(new InputEvent("input", { bubbles: true }))
      })
    expect(alert()?.textContent).toContain("Delete Team?")
    expect(document.activeElement).toBe(field())
    expect(button("Delete Space", alert()!).disabled).toBe(true)
    type("delete")
    expect(button("Delete Space", alert()!).disabled).toBe(true)
    type("DELETE")
    await press(button("Cancel", alert()!))
    await press(button("Delete Space…"))
    expect(field().value).toBe("")
    type("DELETE")
    await press(button("Delete Space", alert()!))
    expect(sent("deleteSpace")).toEqual([{ kind: "deleteSpace", spaceId: team }])
    await answer({ status: "confirmed" })
    expect(alert()).toBeNull()
  })

  it("does not count the groups before the server has said which there are", async () => {
    const design: UserGroupRow = { kind: "userGroup", id: "4", spaceId: team, name: "design", userIds: [ada], memberCount: 1, currentUserIsMember: false }
    const headings = () => [...document.querySelectorAll("h2")].map((heading) => heading.textContent)
    const status = () => [...document.querySelectorAll('[role="status"]')].map((item) => item.textContent)
    h.core.setGroups([], { complete: false, loading: true })
    await open()
    expect(headings()).toContain("Groups")
    expect(status()).toEqual(["Loading groups…"])
    // One is here from a chat it is in.
    h.core.setGroups([design], { complete: false, loading: true })
    await settle()
    expect(headings()).toContain("Groups")
    expect(document.body.textContent).toContain("@design")
    expect(status()).toEqual([])
    h.core.setGroups([design], { complete: false, failed: true })
    await settle()
    expect(headings()).toContain("Groups")
    expect(status()).toEqual(["Couldn't load the groups."])
    h.core.setGroups([{ ...design, id: "5", name: "support" }])
    await settle()
    expect(headings()).toContain("Groups (2)")
    expect(status()).toEqual([])
  })

  it("does not make a new group of one that is gone while its form is open", async () => {
    const design: UserGroupRow = { kind: "userGroup", id: "4", spaceId: team, name: "design", userIds: [ada], memberCount: 1, currentUserIsMember: false }
    h.core.setGroups([design])
    await open()
    await press(button("Edit"))
    h.core.setGroups([{ ...design, spaceId: spaceId("8") }])
    await settle()
    type("name", "designers")
    await press(button("Save"))
    expect(sent("createUserGroup")).toEqual([])
    expect(sent("updateUserGroup")).toMatchObject([{ groupId: "4", name: "designers" }])
  })

  it("deletes a group only after the alert, then closes its form", async () => {
    h.core.setGroups([{ kind: "userGroup", id: "4", spaceId: team, name: "design", userIds: [ada], memberCount: 1, currentUserIsMember: false }])
    await open()
    await press(button("Edit"))
    await press(button("Delete Group…"))
    expect(sent("deleteUserGroup")).toEqual([])
    expect(alert()?.textContent).toContain("Delete User Group?")
    await press(button("Delete", alert()!))
    expect(sent("deleteUserGroup")).toEqual([{ kind: "deleteUserGroup", groupId: "4" }])
    await answer({ status: "confirmed" })
    expect(alert()).toBeNull()
    expect(has("Delete Group…")).toBe(false)
  })
})

describe("a public space", () => {
  it("says somebody removed cannot come back by its link, and has no second way to say it", async () => {
    h.core.setSpaces([{ kind: "space", id: team, name: "Team", isPublic: true }])
    h.core.setSpaceMembers(team, [{ userId: me, role: "owner" }, { userId: ada }])
    await show(() => <SpacePane session={session} spaceId={team} />)
    await press(document.querySelector<HTMLButtonElement>('button[aria-label="Actions for Ada"]')!)
    const items = await vi.waitFor(() => {
      update(() => {})
      const found = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')]
      if (found.length === 0) throw new Error("No menu")
      return found
    })
    expect(items.map((item) => item.textContent?.trim())).toEqual(["Remove from Space…"])
    await press(items[0]!)
    expect(alert()?.textContent).toContain("won’t be able to rejoin")
  })
})

describe("a page whose subject is not there", () => {
  it("says so for a space, once the account has caught up, and offers nothing", async () => {
    await show(() => <SpacePane session={session} spaceId={spaceId("999")} />)
    // A new browser has none of them yet.
    expect(document.body.textContent).toBe("")
    h.core.setConnection("connected")
    await settle()
    expect(document.body.textContent).toBe("This space isn't available.")
    expect(document.querySelectorAll("button, input").length).toBe(0)
  })

  it("says so for a person, and offers Message once the person is here", async () => {
    await show(() => <UserPane session={session} userId={userId("999")} onDirectChat={() => {}} />)
    h.core.setConnection("connected")
    await settle()
    expect(document.body.textContent).toBe("This person isn't available.")
    expect(document.querySelectorAll("button").length).toBe(0)
    h.core.setUsers([{ kind: "user", id: userId("999"), firstName: "Nia" }])
    await settle()
    expect(document.body.textContent).toBe("NNiaMessage")
  })
})

describe("a person's page", () => {
  const bo = userId("3")

  it("is made of Chat Info's parts: what they share in a card, the email only when the server gave it", async () => {
    h.core.setUsers([{ kind: "user", id: bo, firstName: "Bo", username: "bo", bio: "Builds things", timeZone: "Asia/Tokyo" }])
    const copied: string[] = []
    await show(() => <UserPane session={session} userId={bo} timeZone="UTC" copyText={(text) => copied.push(text)} onDirectChat={() => {}} />)
    expect(document.querySelector("header p")?.textContent).toMatch(/^\d.*\(\+9 hr\)$/)
    const card = () => document.querySelector('[aria-label="About"]')!
    expect([...card().querySelectorAll("[dir=auto]")].map((value) => value.textContent)).toEqual(["Builds things", "@bo"])
    update(() => card().querySelector("button")!.click())
    expect(copied).toEqual(["@bo"])
    h.core.setUsers([{ kind: "user", id: bo, firstName: "Bo", email: "bo@example.com" }])
    await settle()
    expect(card().textContent).toBe("emailbo@example.com")
  })

  it("gives way to the Chat Info of the chat with them, when it is on the device as the page opens", async () => {
    h.core.setDialog({ kind: "dialog", id: "3", chatId: chatId("30"), peerUserId: bo } as never)
    h.core.setUsers([{ kind: "user", id: bo, firstName: "Bo" }])
    const went: string[] = []
    await show(() => <UserPane session={session} userId={bo} onDirectChat={(id) => went.push(id)} />)
    expect(went).toEqual(["30"])
    // Nothing of a page that is on its way out.
    expect(document.querySelectorAll("header, button").length).toBe(0)
  })

  it("does not when the chat comes later: Message is what opens it then", async () => {
    h.core.setUsers([{ kind: "user", id: bo, firstName: "Bo" }])
    const went: string[] = []
    await show(() => <UserPane session={session} userId={bo} onDirectChat={(id) => went.push(id)} />)
    h.core.setDialog({ kind: "dialog", id: "3", chatId: chatId("30"), peerUserId: bo } as never)
    await settle()
    expect(went).toEqual([])
    expect(has("Message")).toBe(true)
  })
})

describe("the focus around a form inside a page", () => {
  /** Where the focus goes once a form's result is on the page. */
  const focused = (expected: () => Element) =>
    vi.waitFor(() => {
      update(() => {})
      expect(document.activeElement).toBe(expected())
    })
  /** What a press by mouse does: the focus, then the click. */
  it("is the first field of a new group, keeps no old error, and goes back to the button", async () => {
    h.core.setSpaceMembers(team, [{ userId: me, role: "owner" }, { userId: ada }])
    await show(() => <SpacePane session={session} spaceId={team} />)
    await click("New Group…")
    expect(document.activeElement).toBe(input("name"))
    await click("Create Group")
    expect(document.body.textContent).toContain("Give the group a name.")
    await focused(() => input("name"))
    type("name", "design")
    expect(document.body.textContent).not.toContain("Give the group a name.")
    type("name", "")
    await click("Create Group")
    await click("Cancel")
    expect(document.activeElement).toBe(button("New Group…"))
    await click("New Group…")
    expect(document.body.textContent).not.toContain("Give the group a name.")
    type("name", "design")
    await click("Create Group")
    await answer({ status: "rejected", reason: "server", message: "Not now." })
    await focused(() => input("name"))
    await click("Create Group")
    await answer({ status: "confirmed" })
    await settle()
    await focused(() => button("New Group…"))
  })

  it("stays in the field while Return saves", async () => {
    await show(() => <BotsSection session={session} list={bots()} />)
    await click("New Bot…")
    type("name", "Helper")
    type("username", "abot")
    input("username").focus()
    await press(button("Create Bot"))
    expect(sent("createBot")).toEqual([{ kind: "createBot", name: "Helper", username: "abot" }])
    expect(button("Creating…").getAttribute("aria-disabled")).toBe("true")
    expect(input("username").disabled).toBe(false)
    expect(document.activeElement).toBe(input("username"))
  })

  it("is the first field of a new bot, whose refusal goes with the form", async () => {
    await show(() => <BotsSection session={session} list={bots()} />)
    await click("New Bot…")
    expect(document.activeElement).toBe(input("name"))
    type("name", "Helper")
    type("username", "helper")
    await click("Create Bot")
    expect(document.body.textContent).toContain("The username ends in")
    await click("Cancel")
    expect(document.body.textContent).not.toContain("The username ends in")
    expect(document.activeElement).toBe(button("New Bot…"))
  })

  it("is the first person who may be left out when a thread is made private", async () => {
    const id = chatId("10")
    h.core.setChat({ kind: "chat", id, title: "Plan", createdBy: me, spaceId: team, isPublic: true })
    h.core.setSpaceMembers(team, [{ userId: me, role: "owner" }, { userId: ada }])
    session.client.subscribe({ kind: "chat", chatId: id })
    await show(() => <ThreadSettings session={session} chatId={id} draft={new ThreadDraft(session, id)} renaming={signal<ChatID | undefined>(undefined)} emoji={emoji} onDeleted={() => {}} />)
    await click("Make Private…")
    expect((document.activeElement as HTMLInputElement).value).toBe(ada)
    await click("Cancel")
    expect(document.activeElement).toBe(button("Make Private…"))
    await click("Make Private…")
    await click("Make Private")
    h.core.setChat({ kind: "chat", id, title: "Plan", createdBy: me, spaceId: team })
    await answer({ status: "confirmed" })
    expect(has("Make Private…")).toBe(false)
    // Public again later, by somebody else: its button does not take the focus.
    await new Promise((resolve) => setTimeout(resolve, 5))
    const elsewhere = document.body.appendChild(document.createElement("textarea"))
    elsewhere.focus()
    h.core.setChat({ kind: "chat", id, title: "Plan", createdBy: me, spaceId: team, isPublic: true })
    await settle()
    expect(has("Make Private…")).toBe(true)
    expect(document.activeElement).toBe(elsewhere)
  })

  let draft: ProfileDraft
  beforeEach(() => (draft = new ProfileDraft(session)))
  afterEach(() => draft.dispose())

  it("does not say Saved for an emptied username, and clears what it said on the next change", async () => {
    vi.spyOn(session.me, "get").mockReturnValue({ kind: "user", id: me, firstName: "Mo", username: "mo" })
    vi.spyOn(session.me, "peek").mockReturnValue({ kind: "user", id: me, firstName: "Mo", username: "mo" })
    await show(() => <ProfileEditor session={session} draft={draft} />)
    type("username", "")
    await click("Save")
    expect(document.body.textContent).toContain("Enter a username.")
    expect(sent("updateProfile")).toEqual([])
    type("username", "mo2")
    await click("Save")
    expect(sent("updateProfile")).toEqual([{ kind: "updateProfile", username: "mo2" }])
    await answer({ status: "confirmed" })
    expect(document.body.textContent).toContain("Saved")
    type("lastName", "R")
    expect(document.body.textContent).not.toContain("Saved")
  })

  it("is back on Save, or in a field after a refusal, once a profile was sent", async () => {
    vi.spyOn(session.me, "get").mockReturnValue({ kind: "user", id: me, firstName: "Mo", username: "mo" })
    await show(() => <ProfileEditor session={session} draft={draft} />)
    type("lastName", "R")
    await click("Save")
    await answer({ status: "rejected", reason: "server", message: "Not now." })
    await focused(() => input("firstName"))
    await click("Save")
    await answer({ status: "confirmed" })
    await focused(() => button("Save"))
  })
})

describe("the profile", () => {
  const person = signal<UserRow>({ kind: "user", id: me, firstName: "Mo", username: "mo" })
  let draft: ProfileDraft
  beforeEach(() => {
    person.set({ kind: "user", id: me, firstName: "Mo", username: "mo" })
    vi.spyOn(session.me, "get").mockImplementation(() => person.get())
    vi.spyOn(session.me, "peek").mockImplementation(() => person.peek())
    draft = new ProfileDraft(session)
  })
  afterEach(() => draft.dispose())
  const bio = () => document.querySelector<HTMLTextAreaElement>('textarea[name="bio"]')!
  const save = () => button("Save").getAttribute("aria-disabled") !== "true"

  it("has something to save only while it differs from the account's", async () => {
    await show(() => <ProfileEditor session={session} draft={draft} />)
    expect(save()).toBe(false)
    type("lastName", "R")
    expect(save()).toBe(true)
    type("lastName", "")
    expect(save()).toBe(false)
  })

  it("sends a bio that was changed or emptied, and never one it only shows", async () => {
    await show(() => <ProfileEditor session={session} draft={draft} />)
    // The server says it after the page is open.
    update(() => person.set({ ...person.peek(), bio: "Here since the start" }))
    expect(bio().value).toBe("Here since the start")
    type("lastName", "R")
    await click("Save")
    expect(sent("updateProfile")).toEqual([{ kind: "updateProfile", lastName: "R" }])
    await answer({ status: "confirmed" })
    update(() => {
      bio().value = " "
      bio().dispatchEvent(new InputEvent("input", { bubbles: true }))
    })
    await click("Save")
    expect(sent("updateProfile").at(-1)).toEqual({ kind: "updateProfile", bio: "" })
  })

  it("keeps what was typed when the page is left, and counts it as unsaved", async () => {
    await show(() => <ProfileEditor session={session} draft={draft} />)
    type("lastName", "Rajabi")
    expect(draft.unsaved).toBe(true)
    mounted!.unmount()
    await show(() => <ProfileEditor session={session} draft={draft} />)
    expect(input("lastName").value).toBe("Rajabi")
  })

  it("follows the account again for a field that was put back, and never sends it", async () => {
    await show(() => <ProfileEditor session={session} draft={draft} />)
    type("firstName", "Moe")
    type("firstName", "Mo")
    // Changed on another device.
    update(() => person.set({ ...person.peek(), firstName: "Mohammad" }))
    expect(input("firstName").value).toBe("Mohammad")
    type("lastName", "R")
    await click("Save")
    expect(sent("updateProfile")).toEqual([{ kind: "updateProfile", lastName: "R" }])
  })

  it("does not say an earlier visit's Saved or photo error", async () => {
    await show(() => <ProfileEditor session={session} draft={draft} />)
    type("lastName", "R")
    await click("Save")
    await answer({ status: "confirmed" })
    expect(document.body.textContent).toContain("Saved")
    void draft.setPhoto(new File(["x"], "me.png", { type: "image/png" }))
    await answer({ status: "rejected", reason: "server", message: "Not now." })
    expect(document.body.textContent).toContain("Not now.")
    mounted!.unmount()
    await show(() => <ProfileEditor session={session} draft={draft} />)
    expect(document.body.textContent).not.toContain("Saved")
    expect(document.body.textContent).not.toContain("Not now.")
  })

  it("removes the photo from the photo's own menu, once there is one", async () => {
    await show(() => <ProfileEditor session={session} draft={draft} />)
    expect(document.querySelector('button[aria-label="Add Photo"]')).not.toBeNull()
    update(() => person.set({ ...person.peek(), photoUrl: "https://example.com/me.jpg" }))
    await press(document.querySelector<HTMLElement>('button[aria-label="Change or Remove Photo"]')!)
    await press([...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((item) => item.textContent?.trim() === "Remove Photo")!)
    expect(sent("removeProfilePhoto")).toEqual([{ kind: "removeProfilePhoto" }])
  })
})

describe("lists only the server has", () => {
  const connect = async () => {
    h.core.setConnection("connected")
    await settle()
  }
  for (const [name, view, kind, loading, answered] of [
    ["bots", () => <BotsSection session={session} list={bots()} />, "listBots", "Loading your bots…", { bots: [] }],
    ["devices", () => <OtherDevices session={session} list={devices()} />, "listSessions", "Loading your other devices…", { sessions: [] }],
  ] as const) {
    it(`say why the ${name} are not here, and load them again on request`, async () => {
      await show(view)
      h.core.setConnection("waitingForNetwork")
      await settle()
      expect(document.body.textContent).toContain("You're offline.")
      expect(sent(kind)).toEqual([])
      await connect()
      expect(sent(kind)).toHaveLength(1)
      expect(document.body.textContent).toContain(loading)
      await answer({ status: "rejected", reason: "server", message: "Not now." })
      expect(document.body.textContent).toContain("Not now.")
      expect(document.body.textContent).not.toContain(loading)
      await press(button("Try Again"))
      expect(sent(kind)).toHaveLength(2)
      expect(document.body.textContent).toContain(loading)
      await answer({ status: "confirmed", ...answered })
      expect(document.body.textContent).not.toContain(loading)
      expect(has("Try Again")).toBe(false)
    })
  }
  it("replaces a bot's token and deletes a bot only after the alert", async () => {
    await show(() => <BotsSection session={session} list={bots()} />)
    await connect()
    await answer({ status: "confirmed", bots: [{ userId: ada, name: "Helper", username: "helper_bot" }] })
    await pick("Helper", "Replace Token…")
    expect(sent("rotateBotToken")).toEqual([])
    expect(alert()?.textContent).toContain("This will revoke the existing token.")
    await press(button("Replace Token", alert()!))
    await answer({ status: "confirmed", token: "new-token" })
    expect(alert()).toBeNull()
    expect(document.querySelector("code")?.textContent).toBe("new-token")
    await pick("Helper", "Delete…")
    expect(sent("deleteBot")).toEqual([])
    expect(alert()?.textContent).toContain("This will delete Helper")
    await press(button("Delete Bot", alert()!))
    expect(sent("deleteBot")).toEqual([{ kind: "deleteBot", botUserId: ada }])
    await answer({ status: "confirmed" })
    expect(document.querySelectorAll("li")).toHaveLength(0)
  })

  it("draws a bot in the colour it has everywhere else, before its row is here and after", async () => {
    await show(() => <BotsSection session={session} list={bots()} />)
    await connect()
    const row = { kind: "user", id: userId("77"), firstName: "Helper", lastName: "Two", bot: true } as const
    avatarSeeds.length = 0
    await answer({ status: "confirmed", bots: [{ userId: row.id, name: "Helper Two", username: "helper_bot" }] })
    h.core.setUsers([row])
    await settle()
    expect(session.client.store.peekRow("user:77")).toBeDefined()
    expect(new Set(avatarSeeds)).toEqual(new Set([userAvatarSeed(row)]))
  })

  it("signs another device out only after the alert", async () => {
    await show(() => <OtherDevices session={session} list={devices()} />)
    await connect()
    const device = (id: string, current: boolean) => ({ id, clientType: "web", current, lastActiveAt: 1_760_000_000 })
    await answer({ status: "confirmed", sessions: [device("1", true), device("2", false)] })
    await press(button("Sign Out…"))
    expect(sent("revokeSession")).toEqual([])
    expect(alert()?.textContent).toContain("Sign Out Web?")
    await press(button("Sign Out", alert()!))
    expect(sent("revokeSession")).toEqual([{ kind: "revokeSession", sessionId: "2" }])
    await answer({ status: "confirmed" })
    expect(alert()).toBeNull()
    expect(document.querySelectorAll("li")).toHaveLength(0)
  })

  it("loads the devices again once, on coming back from confirming a sign-out by email", async () => {
    await show(() => <OtherDevices session={session} list={devices()} />)
    await connect()
    const device = (id: string, current: boolean) => ({ id, clientType: "web", current, lastActiveAt: 1_760_000_000 })
    await answer({ status: "confirmed", sessions: [device("1", true), device("2", false)] })
    const comeBack = () => update(() => void window.dispatchEvent(new Event("focus")))
    await comeBack()
    expect(sent("listSessions")).toHaveLength(1)
    await press(button("Sign Out…"))
    await press(button("Sign Out", alert()!))
    await answer({ status: "rejected", reason: "server", message: "Check your email." })
    await comeBack()
    expect(sent("listSessions")).toHaveLength(2)
    await answer({ status: "confirmed", sessions: [device("1", true)] })
    expect(document.querySelectorAll("li")).toHaveLength(0)
    await comeBack()
    expect(sent("listSessions")).toHaveLength(2)
  })

  it("keeps the alert while its action runs, so a refusal is read and no other device's question is answered by it", async () => {
    await show(() => <OtherDevices session={session} list={devices()} />)
    await connect()
    const device = (id: string, current: boolean) => ({ id, clientType: "web", current, lastActiveAt: 1_760_000_000 })
    await answer({ status: "confirmed", sessions: [device("1", true), device("2", false)] })
    const escape = () => update(() => void document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })))
    await press(button("Sign Out…"))
    escape()
    expect(alert()).toBeNull()
    await press(button("Sign Out…"))
    await press(button("Sign Out", alert()!))
    escape()
    expect(alert()).not.toBeNull()
    await answer({ status: "rejected", reason: "server", message: "Not now." })
    expect(alert()?.querySelector('[role="alert"]')?.textContent).toBe("Not now.")
    escape()
    expect(alert()).toBeNull()
  })

  it("has a bot's actions behind its ⋯, which its open form takes the place of and gives the focus back to", async () => {
    await show(() => <BotsSection session={session} list={bots()} />)
    await connect()
    await answer({ status: "confirmed", bots: [{ userId: ada, name: "Helper", username: "helper_bot" }] })
    await pick("Helper", "Edit…")
    expect(more("Helper")).toBeNull()
    expect((document.activeElement as HTMLInputElement).value).toBe("Helper")
    await press(button("Cancel"))
    expect(document.activeElement).toBe(more("Helper"))
    await pick("Helper", "Show Token")
    expect(sent("revealBotToken")).toEqual([{ kind: "revealBotToken", botUserId: ada }])
    await answer({ status: "rejected", reason: "server", message: "Not now." })
    expect(document.body.textContent).toContain("Not now.")
  })
})

it("Settings' lists stay for the next look at their page, which asks again and has no question left open", async () => {
  const list = devices()
  h.core.setConnection("connected")
  await settle()
  const session2 = { id: "2", clientType: "ios", deviceName: "Phone", lastActiveAt: 1, current: false }
  await answer({ status: "confirmed", sessions: [session2] })
  const view = () => <OtherDevices session={session} list={list} />
  await show(view)
  await answer({ status: "confirmed", sessions: [session2] })
  await press(button("Sign Out…"))
  expect(alert()).not.toBeNull()
  mounted!.unmount()
  await show(view)
  expect(document.body.textContent).toContain("Phone")
  expect(document.querySelector("dialog[open]")).toBeNull()
  await answer({ status: "confirmed", sessions: [] })
  expect(document.body.textContent).toContain("You're signed in only here.")
})

it("says no notification mode before the server has, and takes no choice until then", async () => {
  await show(() => <NotificationModePicker session={session} />)
  const group = document.querySelector("fieldset")!
  const chosen = () => [...group.querySelectorAll("input")].filter((input) => input.checked).map((input) => input.value)
  expect(chosen()).toEqual([])
  expect(group.disabled).toBe(true)
  expect(group.getAttribute("aria-busy")).toBe("true")
  const sub = h.core.scripted.posted.findLast((command) => command.kind === "subscribe" && command.query.kind === "userSettings")
  if (sub?.kind !== "subscribe") throw new Error("not asked for")
  h.core.scripted.patch({
    rows: [{ op: "upsert", row: { kind: "settings", id: "account", notifications: { mode: "none" } } }],
    lists: [{ sub: sub.sub, op: "replace", keys: ["settings:account"] }],
  })
  await settle()
  expect(chosen()).toEqual(["none"])
  expect(group.disabled).toBe(false)
  expect(group.hasAttribute("aria-busy")).toBe(false)
})
