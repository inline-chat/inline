/** Text typed or sent before the core was ready, through a closed page and the next start. */

import { rowKey, type Intent } from "@inline/core-protocol"
import { createComposerController } from "@inline/composer"
import { describe, expect, it } from "vitest"
import { account, answer, authStorage, cid, openTab, uid, type Tab } from "./boot-snapshot/test-support"
import { KEPT_TEXT_KEY } from "./kept-text"
import { memoryStorage } from "./test-fixtures"

const signedIn = () => authStorage({ userId: uid(7), token: "t7" })
const intents = (tab: Tab): Intent[] => (tab.cores[0]?.endpoint.commands("intent") ?? []).map((command) => command.intent)
const texts = (tab: Tab) => intents(tab).filter((intent) => intent.kind === "sendText" || intent.kind === "saveDraft")

const settle = (tab: Tab, kind: Intent["kind"], status: "accepted" | "rejected") => {
  const settled = tab.cores[0]!.endpoint
    .commands("intent")
    .filter((command) => command.intent.kind === kind)
    .map(({ tx }) => ({ tx, status, ...(status === "rejected" ? { reason: "invalid" as const } : {}) }))
  tab.cores[0]!.endpoint.patch({ settled })
}

describe("text the core had not taken when the page closed", () => {
  it("sends a message again at the next start, under the same key, and forgets it once the core has it", async () => {
    const local = memoryStorage()
    const auth = signedIn()
    const first = openTab(auth, { local })
    await first.settle()
    void first.session()!.openChat(cid(1)).model.send("sent early", undefined, undefined, { draftRevision: 9 })
    first.fake.lifecycle.pageHide(false)
    const [sent] = texts(first)

    const next = openTab(auth, { local })
    await next.settle()
    expect(texts(next)).toEqual([sent])
    // Closed again before the core was ready: still there.
    next.fake.lifecycle.pageHide(false)
    const third = openTab(auth, { local })
    await third.settle()
    expect(texts(third)).toEqual([sent])
    settle(third, "sendText", "accepted")
    await third.settle()
    expect(local.getItem(KEPT_TEXT_KEY)).toBeNull()
  })

  it("shows a draft in the first frame of the next start, and saves it", async () => {
    const local = memoryStorage()
    const auth = signedIn()
    const first = openTab(auth, { local })
    await first.settle()
    first.session()!.openChat(cid(1)).model.saveDraft("h", undefined, 1)
    first.session()!.openChat(cid(1)).model.saveDraft("half typed", undefined, 8)
    first.fake.lifecycle.pageHide(false)

    const next = openTab(auth, { local })
    await next.settle()
    expect(next.session()!.openChat(cid(1)).model.draft.peek()).toMatchObject({ text: "half typed", revision: 8 })
    expect(texts(next)).toEqual([{ kind: "saveDraft", chatId: cid(1), text: "half typed", revision: 8 }])
  })

  it("keeps what was typed before the stored draft was known through two closed pages, as one draft to join", async () => {
    const local = memoryStorage()
    const auth = signedIn()
    const first = openTab(auth, { local })
    await first.settle()
    first.session()!.openChat(cid(1)).model.saveDraft("hello", undefined, 5, { from: "" })
    first.fake.lifecycle.pageHide(false)
    // The next page shows it, and is typed into and closed before its core is ready too.
    const next = openTab(auth, { local })
    await next.settle()
    next.session()!.openChat(cid(1)).model.saveDraft("hello more", undefined, 9, { from: "hello" })
    next.fake.lifecycle.pageHide(false)
    const third = openTab(auth, { local })
    await third.settle()
    expect(texts(third)).toEqual([
      { kind: "saveDraft", chatId: cid(1), text: "hello more", revision: 9, unseen: { from: "", saved: "hello" } },
    ])
  })

  it("keeps a message the core refuses as the chat's draft", async () => {
    const local = memoryStorage()
    const auth = signedIn()
    const first = openTab(auth, { local })
    await first.settle()
    void first.session()!.openChat(cid(1)).model.send("no such chat", undefined, undefined, { draftRevision: 9 })
    first.fake.lifecycle.pageHide(false)
    const next = openTab(auth, { local })
    await next.settle()
    settle(next, "sendText", "rejected")
    await next.settle()
    expect(next.session()!.openChat(cid(1)).model.draft.peek()?.text).toBe("no such chat")
  })

  it("keeps two tabs' text, and only what a later send or draft did not replace", async () => {
    const local = memoryStorage()
    const auth = signedIn()
    const tabs = [openTab(auth, { local }), openTab(auth, { local })]
    for (const tab of tabs) await tab.settle()
    tabs[0]!.session()!.openChat(cid(1)).model.saveDraft("draft then sent", undefined, 4)
    void tabs[0]!.session()!.openChat(cid(1)).model.send("draft then sent", undefined, undefined, { draftRevision: 4 })
    tabs[1]!.session()!.openChat(cid(2)).model.saveDraft("in the other tab", undefined, 3)
    for (const tab of tabs) tab.fake.lifecycle.pageHide(false)
    const next = openTab(auth, { local })
    await next.settle()
    expect(texts(next).map((intent) => [intent.kind, "text" in intent && intent.text])).toEqual([
      ["sendText", "draft then sent"],
      ["saveDraft", "in the other tab"],
    ])
  })

  it("keeps nothing while the core is running, and forgets what was kept if the page stayed", async () => {
    const local = memoryStorage()
    const tab = openTab(signedIn(), { local })
    await tab.settle()
    tab.session()!.openChat(cid(1)).model.saveDraft("early", undefined, 5)
    tab.fake.lifecycle.pageHide(true)
    expect(local.getItem(KEPT_TEXT_KEY)).toContain("early")
    answer(tab.cores[0]!, account())
    settle(tab, "saveDraft", "accepted")
    await tab.settle()
    expect(local.getItem(KEPT_TEXT_KEY)).toBeNull()
    tab.session()!.openChat(cid(1)).model.saveDraft("later", undefined, 9)
    tab.fake.lifecycle.pageHide(true)
    expect(local.getItem(KEPT_TEXT_KEY)).toBeNull()
  })

  it("is erased on sign-out, and never sent for another account", async () => {
    const local = memoryStorage()
    const first = openTab(signedIn(), { local })
    await first.settle()
    first.session()!.openChat(cid(1)).model.saveDraft("private", undefined, 5)
    first.fake.lifecycle.pageHide(false)
    const other = openTab(authStorage({ userId: uid(8), token: "t8" }), { local })
    await other.settle()
    expect(texts(other)).toEqual([])
    expect(local.getItem(KEPT_TEXT_KEY)).toBeNull()

    const auth = signedIn()
    const again = openTab(auth, { local })
    await again.settle()
    again.session()!.openChat(cid(1)).model.saveDraft("private", undefined, 5)
    again.fake.lifecycle.pageHide(false)
    expect(local.getItem(KEPT_TEXT_KEY)).toContain("private")
    void again.runtime.signOut()
    await again.settle()
    expect(local.getItem(KEPT_TEXT_KEY)).toBeNull()
  })

  it("ignores damaged storage", async () => {
    for (const value of ["{", "null", JSON.stringify({ version: 1, user: uid(7), items: [{ kind: "sendText" }, 4, null] })]) {
      const local = memoryStorage()
      local.setItem(KEPT_TEXT_KEY, value)
      const tab = openTab(signedIn(), { local })
      await tab.settle()
      expect(texts(tab)).toEqual([])
    }
  })
})

describe("the boot snapshot's draft", () => {
  it("is the one last typed, though the core had not answered for it when the page hid", async () => {
    const local = memoryStorage()
    const auth = signedIn()
    const first = openTab(auth, { local })
    await first.settle()
    const chat = first.session()!.openChat(cid(1)).model
    answer(first.cores[0]!, account())
    await first.settle()
    expect(chat.draft.peek()?.text).toBe("half a thought")
    const composer = createComposerController({
      safeUrl: () => null,
      send: () => ({ status: "accepted" }),
      saveDraft: (text, entities, revision) => chat.saveDraft(text, entities, revision),
      initial: chat.draft.peek()!,
      clock: first.time,
    })
    composer.setSelection({ anchor: 14, focus: 14 })
    composer.insertText(" more")
    const release = first.runtime.unsavedWork.onFlush(() => composer.flushDraft())
    first.fake.lifecycle.pageHide(false)
    release()

    const next = openTab(auth, { local })
    const model = next.session()!.openChat(cid(1)).model
    expect(next.session()!.client.store.peekRow(rowKey("draft", cid(1)))).toMatchObject({ text: "half a thought more" })
    expect(model.draft.peek()?.text).toBe("half a thought more")
    expect(model.draftKnown.peek()).toBe(false)
    await next.settle()
    answer(next.cores[0]!, account())
    await next.settle()
    expect(model.draftKnown.peek()).toBe(true)
  })
})

describe("a sign-in that cannot be read", () => {
  it("loses nothing: what was typed meanwhile is kept, and the account's data stays", async () => {
    const auth = signedIn()
    const first = openTab(auth)
    await first.settle()
    answer(first.cores[0]!, account())
    await first.settle()
    first.fake.lifecycle.pageHide(false)

    // The next start shows its first frame, and the browser's storage gives up on the sign-in.
    let giveUp!: () => void
    const load = () => new Promise<never>((_, reject) => (giveUp = () => reject(new Error("The browser's storage did not answer"))))
    const next = openTab({ ...auth, tab: () => ({ ...auth.tab(), load }) } as unknown as typeof auth, { local: first.local })
    next.session()!.openChat(cid(1)).model.saveDraft("typed at the start", undefined, 9)
    giveUp()
    await next.settle()
    expect(next.authStore.getState().status).toBe("storageUnavailable")
    expect(next.phase()).toBe("signedOut")
    expect(next.runtime.signedOutReason.peek()).toBe("unreadable")
    expect(next.erased).toEqual([])
    expect(first.local.getItem(KEPT_TEXT_KEY)).toContain("typed at the start")

    const again = openTab(auth, { local: first.local })
    await again.settle()
    expect(texts(again)).toMatchObject([{ kind: "saveDraft", text: "typed at the start" }])
  })
})
