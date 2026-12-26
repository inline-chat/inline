import { spaceId, userId } from "@inline/ids"
import { scoped } from "@inline/reactive"
import { AccountSession } from "@inline/view/features"
import { afterEach, beforeEach, expect, it } from "vitest"
import { testHarness, type TestHarness } from "../chat-info/testing"
import { PageForms } from "./page-forms"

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

it("counts as unsaved while something is filled in", () => {
  expect(forms.unsaved).toBe(false)
  forms.newThread.people.toggle(userId("2"))
  expect(forms.unsaved).toBe(true)
  forms.newThread.people.toggle(userId("2"))
  expect(forms.unsaved).toBe(false)
  forms.createSpace.link.set("iv1_abcdef")
  expect(forms.unsaved).toBe(true)
})

it("New Thread still searches for people after the pane that first asked for it is gone", () => {
  const [thread, endPane] = scoped(() => forms.newThread)
  endPane()
  thread.people.setQuery("de")
  expect(thread.people.loading.peek()).toBe(true)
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
