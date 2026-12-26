// @vitest-environment happy-dom
/** Files in the composer's own view: choosing, seeing one fail, trying it again, removing it, and sending. */
import type { ChatID, UserID } from "@inline/ids"
import { mount, update, type Mounted } from "@inline/reactive/solid/testing"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { button, hasButton, press, watchConsole } from "../../app/test-view"
import { fakeBlobUrls, scriptedCore } from "../media/test-support"
import * as autocompleteChunk from "./autocomplete-chunk"
import { createComposerAttachments, withAttachments } from "./attachments"
import { ComposerView } from "./ComposerView"
import { createComposerModel, type ComposerModel } from "./model"
import { attachmentStripChunk } from "./strip-chunk"

let core: ReturnType<typeof scriptedCore>
let model: ComposerModel
let mounted: Mounted | undefined
let watched: ReturnType<typeof watchConsole>

beforeEach(async () => {
  watched = watchConsole()
  await attachmentStripChunk.load()
  core = scriptedCore()
  let nextId = 0
  const attachments = createComposerAttachments({
    client: core.client,
    chatId: "7" as ChatID,
    userId: "9" as UserID,
    urls: fakeBlobUrls(),
    clock: core.time,
    newAttachmentId: () => (++nextId).toString(16).padStart(24, "0"),
    placeRows: (row) => ({ row }),
    prober: false,
  })
  model = createComposerModel(
    withAttachments({ clock: core.time, safeUrl: (url) => url, autocompleteChunk, send: () => ({ status: "accepted" }) }, attachments),
  )
  mounted = mount(() => <ComposerView model={model} attachments={attachments} placeholder="Message Ada" />)
})
afterEach(() => {
  mounted?.unmount()
  mounted = undefined
  model.dispose()
  document.body.replaceChildren()
  watched.check()
})

const settle = async () => {
  await core.flush()
  update(() => {})
}
/** What the system's file picker does once files were chosen in it. */
const choose = async (...names: string[]) => {
  const input = document.querySelector<HTMLInputElement>('input[type="file"]')!
  const opened = vi.fn((event: Event) => event.preventDefault())
  input.addEventListener("click", opened, { once: true })
  press("Attach files")
  expect(opened).toHaveBeenCalledOnce()
  Object.defineProperty(input, "files", { configurable: true, value: names.map((name) => new File(["x"], name, { type: "application/pdf" })) })
  update(() => input.dispatchEvent(new Event("change", { bubbles: true })))
  await settle()
}
const listed = () => [...document.querySelectorAll('ul[aria-label="Attachments"] li')].map((item) => item.getAttribute("title"))
const attached = () => core.intents("attachFile").map(({ intent }) => intent.fileName)

it("Attach files takes what was chosen, and Remove takes away the one it is on", async () => {
  await choose("a.pdf", "b.pdf")
  expect(listed()).toEqual(["a.pdf", "b.pdf"])
  expect(attached()).toEqual(["a.pdf", "b.pdf"])
  press("Remove a.pdf")
  expect(listed()).toEqual(["b.pdf"])
})

it("a file that could not be taken says why; trying again keeps it and hands it over once more", async () => {
  await choose("a.pdf", "b.pdf")
  expect(hasButton("Try a.pdf again")).toBe(false)
  core.settle(core.intents("attachFile")[0]!.tx, "rejected", "storageFull")
  await settle()
  expect(listed()).toEqual(["a.pdf: Not enough storage on this device to attach this file.", "b.pdf"])
  press("Try a.pdf again")
  await settle()
  expect(listed()).toEqual(["a.pdf", "b.pdf"])
  expect(attached()).toEqual(["a.pdf", "b.pdf", "a.pdf"])
  expect(hasButton("Try a.pdf again")).toBe(false)
})

it("Send is ready with a file and no text", async () => {
  expect(button("Send").getAttribute("aria-disabled")).toBe("true")
  await choose("a.pdf")
  expect(button("Send").getAttribute("aria-disabled")).toBe("false")
  press("Remove a.pdf")
  expect(button("Send").getAttribute("aria-disabled")).toBe("true")
})
