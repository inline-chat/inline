// @vitest-environment happy-dom
/** Coming into a space and leaving it, on the real pages over a scripted core: what each press sends and where it leads. */
import type { Intent } from "@inline/core-protocol"
import { spaceId, userId } from "@inline/ids"
import { mount, update, type Mounted } from "@inline/reactive/solid/testing"
import { AccountSession } from "@inline/view/features"
import type { JSX } from "@solidjs/web"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { button, field, hasButton, press, typeIn, watchConsole } from "../../app/test-view"
import { testHarness, type TestHarness } from "../chat-info/testing"
import { CreateSpacePane, InvitePane, JoinPublicSpacePane, SpacePane } from "./AccountPanes"
import { CreateSpaceForm } from "./page-forms"

const me = userId("1")
const ada = userId("2")
const team = spaceId("7")
const invitation = `iv1_${"a".repeat(43)}`

let h: TestHarness
let session: AccountSession
let mounted: Mounted | undefined
let watched: ReturnType<typeof watchConsole>

beforeEach(() => {
  watched = watchConsole()
  h = testHarness({ me })
  h.core.setUsers([
    { kind: "user", id: me, firstName: "Mo" },
    { kind: "user", id: ada, firstName: "Ada" },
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
  vi.useRealTimers()
  h.dispose()
  document.body.replaceChildren()
  watched.check()
})

const settle = async () => {
  await h.flush()
  update(() => {})
}
const show = async (view: () => JSX.Element) => {
  mounted = mount(view)
  await settle()
}
const click = async (name: string) => {
  press(name)
  await settle()
}
const sent = <K extends Intent["kind"]>(kind: K) => h.core.intentsOf(kind)
const answer = async (result: { status: "confirmed"; created?: { spaceId: typeof team } } | { status: "rejected"; reason: "server"; message: string }) => {
  h.core.publish([{ tx: h.core.intents.at(-1)!.tx, ...result } as never])
  await settle()
}
const refuse = (message: string) => answer({ status: "rejected", reason: "server", message })
const at = () => session.workspace.focusedDestination.peek()

describe("joining a space", () => {
  it("from an invitation: Join Space sends its token, says a refusal, and opens the space", async () => {
    session.workspace.open({ kind: "invite", token: invitation })
    await show(() => <InvitePane session={session} token={invitation} />)
    await click("Join Space")
    expect(sent("joinSpaceByInvite")).toEqual([{ kind: "joinSpaceByInvite", token: invitation }])
    expect(button("Joining…").getAttribute("aria-disabled")).toBe("true")
    await refuse("Not now.")
    expect(document.querySelector('[role="alert"]')?.textContent).toContain("Not now.")
    expect(at().kind).toBe("invite")
    await click("Join Space")
    await answer({ status: "confirmed", created: { spaceId: team } })
    expect(at()).toEqual({ kind: "space", spaceId: team, page: "members" })
  })

  it("from a pasted link on Create or Join a Space", async () => {
    session.workspace.open({ kind: "createSpace" })
    const form = new CreateSpaceForm(session)
    await show(() => <CreateSpacePane session={session} form={form} />)
    typeIn(field("link"), `https://inline.chat/invite/${invitation}`)
    await click("Join Space")
    expect(sent("joinSpaceByInvite")).toEqual([{ kind: "joinSpaceByInvite", token: invitation }])
    expect(sent("createSpace")).toEqual([])
    await answer({ status: "confirmed", created: { spaceId: team } })
    expect(at()).toEqual({ kind: "space", spaceId: team, page: "members" })
    form.dispose()
  })

  it("a public one by its handle", async () => {
    await show(() => <JoinPublicSpacePane session={session} handle="acme" />)
    await click("Join Space")
    expect(sent("joinPublicSpace")).toEqual([{ kind: "joinPublicSpace", handle: "acme" }])
    await answer({ status: "confirmed", created: { spaceId: team } })
    expect(at()).toEqual({ kind: "space", spaceId: team, page: "members" })
  })
})

it("creating a space sends its name and opens it", async () => {
  session.workspace.open({ kind: "createSpace" })
  const form = new CreateSpaceForm(session)
  await show(() => <CreateSpacePane session={session} form={form} />)
  typeIn(field("name"), "Design")
  await click("Create Space")
  expect(sent("createSpace")).toMatchObject([{ name: "Design" }])
  await answer({ status: "confirmed", created: { spaceId: team } })
  expect(at()).toEqual({ kind: "space", spaceId: team, page: "members" })
  form.dispose()
})

describe("leaving a space", () => {
  const open = async (mine: "owner" | "member") => {
    vi.useFakeTimers({ toFake: ["Date"] })
    h.core.setSpaceMembers(team, [{ userId: me, role: mine }, { userId: ada, role: mine === "owner" ? "member" : "owner" }])
    session.workspace.open({ kind: "space", spaceId: team, page: "members" })
    await show(() => <SpacePane session={session} spaceId={team} />)
  }
  /** Past the time in which a second press is a double click. */
  const aMomentLater = () => vi.advanceTimersByTime(1_000)

  it("Delete Space asks, takes no double click for the answer, and Cancel takes it back", async () => {
    await open("owner")
    await click("Delete Space…")
    expect(document.body.textContent).toContain("deleted for everyone in it")
    await click("Delete for Everyone")
    expect(sent("deleteSpace")).toEqual([])
    await click("Cancel")
    expect(hasButton("Delete for Everyone")).toBe(false)
    aMomentLater()
    await click("Delete Space…")
    aMomentLater()
    await click("Delete for Everyone")
    expect(sent("deleteSpace")).toEqual([{ kind: "deleteSpace", spaceId: team }])
    await answer({ status: "confirmed" })
    expect(at()).toEqual({ kind: "empty" })
  })

  it("a refused Delete Space stays on the page and says why", async () => {
    await open("owner")
    await click("Delete Space…")
    aMomentLater()
    await click("Delete for Everyone")
    await refuse("Not now.")
    expect(document.body.textContent).toContain("Not now.")
    expect(at().kind).toBe("space")
  })

  it("anyone else leaves it", async () => {
    await open("member")
    expect(hasButton("Delete Space…")).toBe(false)
    await click("Leave Space…")
    aMomentLater()
    await click("Leave for Good")
    expect(sent("leaveSpace")).toEqual([{ kind: "leaveSpace", spaceId: team }])
    expect(sent("deleteSpace")).toEqual([])
  })
})
