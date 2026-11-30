import { describe, expect, it } from "vitest"
import { pickFiles, type FileInputLike, type PickFilesDocument } from "./pick-files"

const fakeDocument = () => {
  const listeners = new Map<string, () => void>()
  const appended: FileInputLike[] = []
  let removed = 0
  let clicked = 0
  const input: FileInputLike & { files: File[] | null } = {
    type: "",
    accept: "",
    multiple: false,
    files: null,
    style: { display: "" },
    addEventListener: (type, listener) => void listeners.set(type, listener),
    click: () => void (clicked += 1),
    remove: () => void (removed += 1),
  }
  const doc: PickFilesDocument = {
    createElement: () => input,
    body: { append: (node) => void appended.push(node) },
  }
  return { doc, input, fire: (type: string) => listeners.get(type)?.(), appended, removed: () => removed, clicked: () => clicked }
}

describe("pickFiles", () => {
  it("opens a hidden input in the document and resolves with the chosen files, then removes it", async () => {
    const f = fakeDocument()
    const picked = pickFiles(f.doc, { accept: "image/*" })
    expect(f.appended).toHaveLength(1)
    expect(f.input).toMatchObject({ type: "file", accept: "image/*", multiple: false, style: { display: "none" } })
    expect(f.clicked()).toBe(1)
    const file = new File(["x"], "a.png", { type: "image/png" })
    f.input.files = [file]
    f.fire("change")
    await expect(picked).resolves.toEqual([file])
    expect(f.removed()).toBe(1)
  })

  it("settles with no files when the dialog is dismissed", async () => {
    const f = fakeDocument()
    const picked = pickFiles(f.doc, { multiple: true })
    expect(f.input.multiple).toBe(true)
    f.fire("cancel")
    await expect(picked).resolves.toEqual([])
    expect(f.removed()).toBe(1)
  })

  it("resolves with nothing when there is no body to attach to", async () => {
    await expect(pickFiles({ createElement: () => fakeDocument().input, body: null })).resolves.toEqual([])
  })
})
