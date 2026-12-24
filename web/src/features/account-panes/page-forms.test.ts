import { chatId, spaceId, userId } from "@inline/ids"
import { AccountSession } from "@inline/view/features"
import { scoped } from "@inline/reactive"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { testHarness, type TestHarness } from "../chat-info/testing"
import { PageForms } from "./page-forms"

const space = (id: string) => ({ kind: "space" as const, id: spaceId(id), name: `Space ${id}` })
let h: TestHarness
let forms: PageForms
beforeEach(() => {
  h = testHarness({ me: userId("1") })
  const session = new AccountSession({
    userId: userId("1"),
    token: "t",
    connect: () => ({ core: h.core.endpoint, client: h.client, close: () => {} }),
    clock: h.time,
  })
  forms = new PageForms(session)
  h.core.intentMode = "hold"
})
afterEach(() => {
  forms.dispose()
  h.dispose()
})
const answer = async (result: { status: "confirmed"; created?: object } | { status: "rejected"; reason: "server"; message?: string }) => {
  await h.flush()
  h.core.publish([{ tx: h.core.intents.at(-1)!.tx, ...result }])
  await h.flush()
}

describe("New Thread's form", () => {
  it("sends the people picked, keeps everything when refused and says why, and is empty once the thread is made", async () => {
    const form = forms.newThread
    form.title.set(" Launch ")
    form.people.toggle(userId("2"))
    const refused = form.submit()
    await answer({ status: "rejected", reason: "server", message: "A thread with that name already exists." })
    expect(await refused).toBeUndefined()
    expect(form.form.error.peek()).toBe("A thread with that name already exists.")
    expect([form.title.peek(), form.people.pickedIds.peek()]).toEqual([" Launch ", ["2"]])

    const made = form.submit()
    await answer({ status: "confirmed", created: { chatId: chatId("9") } })
    expect(await made).toBe("9")
    expect(h.core.intentsOf("createThread").at(-1)).toEqual({ kind: "createThread", title: "Launch", participantIds: ["2"] })
    expect([form.title.peek(), form.people.pickedIds.peek(), form.people.isOpen.peek()]).toEqual(["", [], true])
  })

  it("still searches for people after the pane that first asked for it is gone", () => {
    const [form, endPane] = scoped(() => forms.newThread)
    endPane()
    form.people.setQuery("de")
    expect(form.people.loading.peek()).toBe(true)
  })

  it("takes the space it is opened for, once, and keeps a later choice", () => {
    h.core.setSpaces([space("3"), space("4")])
    const form = forms.newThread
    form.opened(spaceId("3"))
    expect(form.where.peek()).toBe("3")
    form.choose(undefined)
    form.opened(spaceId("3"))
    form.opened(undefined)
    expect(form.where.peek()).toBeUndefined()
    form.opened(spaceId("4"))
    expect(form.where.peek()).toBe("4")
  })

  it("goes to Home, as the page says, once the space chosen was left", async () => {
    h.core.setSpaces([space("3")])
    const form = forms.newThread
    form.choose(spaceId("3"))
    await h.flush()
    expect(form.where.peek()).toBe("3")
    h.core.setSpaces([])
    await h.flush()
    expect(form.where.peek()).toBeUndefined()
    form.title.set("Launch")
    void form.submit()
    expect(h.core.intentsOf("createThread")).toEqual([{ kind: "createThread", title: "Launch" }])
  })

  it("counts as unsaved while something is filled in", () => {
    expect(forms.unsaved).toBe(false)
    forms.newThread.title.set("Launch")
    expect(forms.unsaved).toBe(true)
    forms.newThread.title.set(" ")
    expect(forms.unsaved).toBe(false)
    forms.createSpace.link.set("iv1_abcdef")
    expect(forms.unsaved).toBe(true)
  })
})

it("Create a Space clears what was used, and an ended session answers nothing", async () => {
  const form = forms.createSpace
  form.name.set("Acme")
  form.link.set("iv1_abcdef")
  const made = form.create()
  await answer({ status: "confirmed", created: { spaceId: spaceId("7") } })
  expect(await made).toBe("7")
  expect([form.name.peek(), form.link.peek()]).toEqual(["", "iv1_abcdef"])
  const joined = form.join()
  forms.dispose()
  await answer({ status: "confirmed", created: { spaceId: spaceId("8") } })
  expect(await joined).toBeUndefined()
})
