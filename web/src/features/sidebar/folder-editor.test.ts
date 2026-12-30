import type { FolderRow, RowKey } from "@inline/core-protocol"
import { userId } from "@inline/ids"
import { AccountSession } from "@inline/view/features"
import { afterEach, beforeEach, expect, it } from "vitest"
import { testHarness, type TestHarness } from "../chat-info/testing"
import { createEmojiEngine } from "../emoji/engine"
import { createEmojiServices } from "../emoji/services"
import { createEmojiSupport } from "../emoji/support"
import { memoryKeyValueStore } from "../emoji/usage"
import { FolderEditor } from "./folder-editor"

let t: TestHarness
let session: AccountSession
let editor: FolderEditor

const row: FolderRow = { kind: "folder", id: "9", title: "Team", emoji: "🚀", order: "a" }

beforeEach(async () => {
  t = testHarness({ me: userId("1") })
  session = new AccountSession({
    userId: userId("1"),
    token: "t",
    connect: () => ({ core: t.core.endpoint, client: t.client, close: () => {} }),
    clock: t.time,
  })
  t.core.setFolder(row)
  t.core.answer()
  await t.flush()
  const engine = createEmojiEngine()
  editor = new FolderEditor(
    session,
    createEmojiServices({ store: memoryKeyValueStore(), now: () => 0, importEngine: () => Promise.resolve(engine), support: createEmojiSupport({ probe: () => undefined }) }),
  )
})
afterEach(() => {
  editor.dispose()
  session.dispose()
  t.dispose()
})

const folder = () => session.sidebar.folder("folder:9" as RowKey).peek()!

it("makes a folder with a name and an emoji, once it has a name", async () => {
  editor.create()
  expect(editor.canSave.peek()).toBe(false)
  await editor.save()
  editor.title.set("   ")
  expect(editor.canSave.peek()).toBe(false)
  await editor.save()
  expect(t.core.intentsOf("createFolder")).toEqual([])
  editor.title.set("  Reading   list ")
  editor.picker.choose("📚")
  void editor.save()
  await t.flush()
  expect(t.core.intentsOf("createFolder")).toEqual([{ kind: "createFolder", chatIds: [], title: "Reading list", emoji: "📚" }])
})

it("starts from what the folder has, and sends nothing when that stays", async () => {
  editor.edit(folder())
  expect([editor.title.peek(), editor.emoji.peek()]).toEqual(["Team", "🚀"])
  await editor.save()
  expect(t.core.intentsOf("updateFolder")).toEqual([])
  expect(editor.dialog.isOpen.peek()).toBe(false)

  editor.edit(folder())
  editor.title.set("Crew")
  void editor.save()
  await t.flush()
  expect(t.core.intentsOf("updateFolder")).toEqual([{ kind: "updateFolder", folderId: "9", title: "Crew", emoji: "🚀" }])
})

it("does not keep what was typed for the folder before", () => {
  editor.edit(folder())
  editor.title.set("Half")
  editor.create()
  expect([editor.title.peek(), editor.emoji.peek(), editor.folder.peek()]).toEqual(["", undefined, undefined])
})
