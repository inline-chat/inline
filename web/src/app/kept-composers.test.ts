/** An unfinished edit, a reply, Send as Silent and the New Thread page, through a closed page and the next start. */

import type { ChatID, MessageID } from "@inline/ids"
import { DraftSaves, type ComposerState } from "@inline/view/features"
import { describe, expect, it } from "vitest"
import { authStorage, cid, openTab, uid } from "./boot-snapshot/test-support"
import { KEPT_COMPOSERS_KEY, KeptComposers } from "./kept-composers"
import { memoryStorage } from "./test-fixtures"

const mid = (id: string) => id as MessageID
const edit = (text: string) => ({ messageId: mid("4"), text, entities: [] })
const me = uid(7)

/** One tab's composers over the device's storage. */
const tab = (storage: ReturnType<typeof memoryStorage> | undefined, user = me) => {
  const kept = new KeptComposers(storage, user)
  const drafts = new DraftSaves({} as never)
  drafts.keepIn(kept)
  /** A composer that shows the chat: what it was left with, and what it holds from here on. */
  const show = (chatId: ChatID) => {
    drafts.recall(chatId)
    let state: ComposerState = {
      ...(drafts.unfinishedEdits.has(chatId) ? { edit: drafts.unfinishedEdits.get(chatId)! } : {}),
      ...(drafts.leftReplies.has(chatId) ? { reply: drafts.leftReplies.get(chatId)! } : {}),
    }
    drafts.unfinishedEdits.delete(chatId)
    drafts.leftReplies.delete(chatId)
    const held = drafts.hold(chatId, () => state)
    return {
      state: () => state,
      set: (next: ComposerState) => {
        state = next
        held.changed()
      },
      leave: () => {
        if (state.edit) drafts.unfinishedEdits.set(chatId, state.edit)
        if (state.reply) drafts.leftReplies.set(chatId, state.reply)
        held.release()
      },
    }
  }
  return { kept, drafts, show }
}

describe("what a composer held when the page closed", () => {
  it("is there at the next start: the edit, the reply and Send as Silent", () => {
    const storage = memoryStorage()
    const first = tab(storage)
    first.show(cid(1)).set({ edit: edit("first words, and"), reply: mid("9") })
    first.drafts.silent(cid(1)).set(true)
    first.drafts.flush()
    const next = tab(storage)
    expect(next.show(cid(1)).state()).toEqual({ edit: edit("first words, and"), reply: "9" })
    expect(next.drafts.silent(cid(1)).peek()).toBe(true)
    expect(next.show(cid(2)).state()).toEqual({})
    expect(next.drafts.silent(cid(2)).peek()).toBe(false)
  })

  it("is there at the next start for New Thread too: whether it is public and silent, each on its own", () => {
    const storage = memoryStorage()
    const { kept } = tab(storage)
    kept.writeNewThreadSilent(true)
    expect([tab(storage).kept.readNewThreadSilent(), tab(storage).kept.readNewThreadPublic()]).toEqual([true, false])
    kept.writeNewThreadPublic(true)
    kept.writeNewThreadSilent(false)
    expect([tab(storage).kept.readNewThreadSilent(), tab(storage).kept.readNewThreadPublic()]).toEqual([false, true])
    kept.writeNewThreadPublic(false)
    expect(storage.getItem(KEPT_COMPOSERS_KEY)).toBeNull()
  })

  it("is kept when the chat is left, so it holds back no reload; without storage it does", () => {
    const kept = tab(memoryStorage())
    const chat = kept.show(cid(1))
    chat.set({ edit: edit("half") })
    chat.leave()
    expect(kept.drafts.unsaved).toBe(false)
    expect(kept.show(cid(1)).state()).toEqual({ edit: edit("half") })

    const none = tab(undefined)
    const left = none.show(cid(1))
    left.set({ edit: edit("half") })
    left.leave()
    expect(none.drafts.unsaved).toBe(true)
    expect(none.show(cid(1)).state()).toEqual({ edit: edit("half") })
  })

  it("is gone once the edit is finished or the chat is", () => {
    const storage = memoryStorage()
    const first = tab(storage)
    const chat = first.show(cid(1))
    chat.set({ edit: edit("half") })
    first.drafts.flush()
    chat.set({})
    first.drafts.flush()
    expect(storage.getItem(KEPT_COMPOSERS_KEY)).toBeNull()
    const other = first.show(cid(2))
    other.set({ reply: mid("3") })
    other.leave()
    first.drafts.forget(cid(2))
    expect(storage.getItem(KEPT_COMPOSERS_KEY)).toBeNull()
  })

  it("belongs to the tab that changed it last: a tab that only showed the chat takes nothing away", () => {
    const storage = memoryStorage()
    const a = tab(storage)
    const b = tab(storage)
    const inB = b.show(cid(1))
    const inA = a.show(cid(1))
    inA.set({ edit: edit("typed in A") })
    a.drafts.flush()
    // B hides, and leaves the chat, with nothing of its own.
    b.drafts.flush()
    inB.leave()
    expect(b.show(cid(1)).state()).toEqual({ edit: edit("typed in A") })
    // Finished in A: a third visit finds nothing.
    inA.set({})
    a.drafts.flush()
    expect(tab(storage).show(cid(1)).state()).toEqual({})
  })

  it("with the chat in two panes, is what either of them holds, and the second pane does not take it", () => {
    const storage = memoryStorage()
    const page = tab(storage)
    const one = page.show(cid(1))
    one.set({ edit: edit("in one") })
    page.drafts.flush()
    const two = page.show(cid(1))
    expect(two.state()).toEqual({})
    two.set({ reply: mid("8") })
    page.drafts.flush()
    expect(tab(storage).show(cid(1)).state()).toEqual({ edit: edit("in one"), reply: "8" })
  })

  it("stays in memory when the storage is full", () => {
    const full = { ...memoryStorage(), setItem: () => { throw new Error("full") } } as unknown as ReturnType<typeof memoryStorage>
    const page = tab(full)
    const chat = page.show(cid(1))
    chat.set({ edit: edit("half") })
    chat.leave()
    expect(page.drafts.unsaved).toBe(true)
    expect(page.show(cid(1)).state()).toEqual({ edit: edit("half") })
  })

  it("is one account's, and nothing is written after the account ended", () => {
    const storage = memoryStorage()
    const first = tab(storage)
    const chat = first.show(cid(1))
    chat.set({ edit: edit("private") })
    first.drafts.flush()
    expect(tab(storage, uid(8)).show(cid(1)).state()).toEqual({})
    expect(storage.getItem(KEPT_COMPOSERS_KEY)).toBeNull()

    chat.set({ edit: edit("private too") })
    first.kept.erase()
    first.drafts.flush()
    chat.leave()
    expect(storage.getItem(KEPT_COMPOSERS_KEY)).toBeNull()
  })

  it("ignores damaged storage, and the damaged parts of what is there", () => {
    const at = (value: unknown) => {
      const storage = memoryStorage()
      storage.setItem(KEPT_COMPOSERS_KEY, typeof value === "string" ? value : JSON.stringify(value))
      return tab(storage)
    }
    for (const value of ["{", "null", { version: 9, user: me, chats: { 1: { reply: "4" } } }, { version: 1, user: me, chats: 4 }]) {
      expect(at(value).show(cid(1)).state()).toEqual({})
    }
    const some = at({ version: 1, user: me, chats: { 1: { reply: "4", edit: { messageId: 3 } }, 2: null } })
    expect([some.show(cid(1)).state(), some.show(cid(2)).state()]).toEqual([{ reply: "4" }, {}])
  })
})

it("is erased with the account, in the app", async () => {
  const local = memoryStorage()
  const page = openTab(authStorage({ userId: me, token: "t7" }), { local })
  await page.settle()
  const { drafts } = page.session()!
  drafts.recall(cid(1))
  const held = drafts.hold(cid(1), () => ({ edit: edit("private") }))
  held.changed()
  page.fake.lifecycle.pageHide(false)
  expect(local.getItem(KEPT_COMPOSERS_KEY)).toContain("private")
  void page.runtime.signOut()
  await page.settle()
  held.release()
  expect(local.getItem(KEPT_COMPOSERS_KEY)).toBeNull()
})
