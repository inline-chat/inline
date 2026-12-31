// @vitest-environment happy-dom
import type { RowKey } from "@inline/core-protocol"
import { userId } from "@inline/ids"
import { mount, update } from "@inline/reactive/solid/testing"
import { AccountSession } from "@inline/view/features"
import { expect, it } from "vitest"
import { testHarness } from "../chat-info/testing"
import { createEmojiEngine } from "../emoji/engine"
import { createEmojiServices } from "../emoji/services"
import { createEmojiSupport } from "../emoji/support"
import { memoryKeyValueStore } from "../emoji/usage"
import { FolderDialog } from "./FolderDialog"
import { FolderEditor } from "./folder-editor"

it("opens on the folder's name, all of it chosen, the first time too", async () => {
  const t = testHarness({ me: userId("1") })
  const session = new AccountSession({ userId: userId("1"), token: "t", connect: () => ({ core: t.core.endpoint, client: t.client, close: () => {} }), clock: t.time })
  t.core.setFolder({ kind: "folder", id: "9", title: "Team", order: "a" })
  t.core.answer()
  await t.flush()
  const services = createEmojiServices({
    store: memoryKeyValueStore(),
    now: () => 0,
    importEngine: () => Promise.resolve(createEmojiEngine()),
    support: createEmojiSupport({ probe: () => undefined }),
  })
  const editor = new FolderEditor(session, services)
  const mounted = mount(() => <FolderDialog editor={editor} />)
  const folder = session.sidebar.folder("folder:9" as RowKey).peek()!
  for (let time = 1; time <= 2; time++) {
    update(() => editor.edit(folder))
    await Promise.resolve()
    const field = document.activeElement as HTMLInputElement
    expect([field.value, field.selectionStart, field.selectionEnd]).toEqual(["Team", 0, 4])
    field.setSelectionRange(4, 4)
    update(() => editor.dialog.close("button"))
  }
  mounted.unmount()
  editor.dispose()
  session.dispose()
  t.dispose()
})
