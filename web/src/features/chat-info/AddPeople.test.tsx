// @vitest-environment happy-dom
/** The people search as it renders: keys an input method is using are not the list's. */
import type { SubId } from "@inline/core-protocol"
import { spaceId as toSpaceId, userId as toUserId, type UserID } from "@inline/ids"
import { signal } from "@inline/reactive"
import { mount, update, type Mounted } from "@inline/reactive/solid/testing"
import { flush } from "solid-js"
import { afterEach, describe, expect, it, vi } from "vitest"
import { createAddPeople } from "./add-people"
import { AddPeopleBody } from "./ChatInfoPane"
import { testHarness, type TestHarness } from "./testing"

const me = toUserId("1")
const space = toSpaceId("7")

let h: TestHarness | undefined
let mounted: Mounted | undefined
afterEach(() => {
  mounted?.unmount()
  mounted = undefined
  h?.dispose()
  h = undefined
})

describe("the people search", () => {
  it("leaves Enter and the arrows to an input method, also in Safari, where the last key comes after the word", async () => {
    h = testHarness({ me })
    h.core.setUsers([2, 3].map((n) => ({ kind: "user", id: toUserId(String(n)), firstName: `Ada ${n}` })))
    h.core.setSpaceMembers(space, [2, 3].map((n) => ({ userId: toUserId(String(n)) })))
    const model = createAddPeople({ client: h.client, spaceId: signal(space), excluded: signal(new Set<UserID>()), onAdd: () => {} })
    model.open()
    mounted = mount(() => <AddPeopleBody model={model} />)
    await h.flush()
    flush()
    const field = mounted.container.querySelector<HTMLInputElement>('input[aria-label="Search people"]')!
    const key = (name: string, init: KeyboardEventInit = {}) =>
      update(() => field.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true, ...init })))
    update(() => model.setQuery("ada"))
    const first = model.listbox.activeId.peek()
    expect(first).not.toBeNull()
    for (const init of [{ isComposing: true, keyCode: 229 }, { keyCode: 229 }]) {
      key("ArrowDown", init)
      key("Enter", init)
      expect(model.listbox.activeId.peek()).toBe(first)
      expect(model.pickedIds.peek()).toEqual([])
    }
    key("Enter")
    expect(model.pickedIds.peek()).toEqual([first])
    model.dispose()
  })

  it("outside a space offers the people with a chat first, and says why there is nobody", async () => {
    h = testHarness({ me })
    h.core.setUsers([{ kind: "user", id: toUserId("2"), firstName: "Ada" }, { kind: "user", id: toUserId("3"), firstName: "Alan" }])
    h.core.setDialog({ kind: "dialog", id: "20", chatId: "20", peerUserId: toUserId("2") } as never)
    const model = createAddPeople({ client: h.client, spaceId: signal(undefined), excluded: signal(new Set<UserID>([me])), onAdd: () => {} })
    model.open()
    await h.flush()
    const shown = () => model.matches.peek().map((person) => person.name)
    expect(shown()).toEqual(["Ada"])
    model.setQuery("a")
    expect(shown()).toEqual(["Ada"])
    model.setQuery("x")
    expect(model.statusText.peek()).toBe("Type a name to find people.")
    model.dispose()
  })

  it("keeps the person the keyboard is on while others come, and says when it could not look for more", async () => {
    h = testHarness({ me })
    h.core.setUsers([2, 3, 4].map((n) => ({ kind: "user", id: toUserId(String(n)), firstName: `Ada ${n}` })))
    const talkedTo = (n: number) => h!.core.setDialog({ kind: "dialog", id: `${n}0`, chatId: `${n}0`, peerUserId: toUserId(String(n)) } as never)
    for (const n of [2, 3]) talkedTo(n)
    const added: UserID[][] = []
    const model = createAddPeople({ client: h.client, spaceId: signal(undefined), excluded: signal(new Set<UserID>([me])), onAdd: (ids) => void added.push([...ids]) })
    model.open()
    await h.flush()
    model.setQuery("ada")
    model.handleKey("ArrowDown")
    const chosen = model.listbox.activeId.peek()
    expect(chosen).toBe(model.matches.peek()[1]!.userId)
    talkedTo(4)
    await h.flush()
    expect(model.matches.peek()).toHaveLength(3)
    expect(model.listbox.activeId.peek()).toBe(chosen)
    model.setQuery("ada ")
    expect(model.listbox.activeId.peek()).toBe(model.matches.peek()[0]!.userId)

    let search: SubId | undefined
    await vi.waitFor(() => {
      const asked = h!.core.scripted.posted.findLast((command) => command.kind === "subscribe" && command.query.kind === "searchUsers")
      search = asked?.kind === "subscribe" ? asked.sub : undefined
      expect(search).toBeDefined()
    })
    h.core.scripted.patch({ resources: [{ sub: search!, value: { kind: "remoteSearch", status: "failed", reason: "offline" } }] })
    await h.flush()
    expect(model.matches.peek()).toHaveLength(3)
    expect(model.statusText.peek()).toBe("Couldn't look for more people.")
    model.dispose()
  })
})
