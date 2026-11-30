import { describe, expect, it } from "vitest"
import { writeClipboardText, type ClipboardDocument, type ClipboardTextarea } from "./clipboard"

const fakeDocument = (copies: boolean) => {
  const log: string[] = []
  const area: ClipboardTextarea = {
    value: "",
    style: { position: "", top: "", left: "", opacity: "" },
    setAttribute: () => {},
    focus: () => void log.push("area focus"),
    select: () => void log.push(`select ${area.value}`),
    remove: () => void log.push("remove"),
  }
  const doc: ClipboardDocument = {
    createElement: () => area,
    body: { appendChild: () => log.push("append") },
    activeElement: { focus: () => void log.push("restore focus") },
    execCommand: () => {
      log.push("copy")
      return copies
    },
  }
  return { doc, log }
}

describe("writeClipboardText", () => {
  it("uses the clipboard API when it works", async () => {
    const written: string[] = []
    const { doc, log } = fakeDocument(true)
    await expect(writeClipboardText({ clipboard: { writeText: async (text) => void written.push(text) }, document: doc }, "hi")).resolves.toBe(true)
    expect(written).toEqual(["hi"])
    expect(log).toEqual([])
  })

  it("falls back to a selected textarea when the API refuses, and gives focus back", async () => {
    const { doc, log } = fakeDocument(true)
    const refused = { writeText: async () => Promise.reject(new Error("NotAllowedError")) }
    await expect(writeClipboardText({ clipboard: refused, document: doc }, "link")).resolves.toBe(true)
    expect(log).toEqual(["append", "area focus", "select link", "copy", "remove", "restore focus"])
  })

  it("reports a copy the browser refused", async () => {
    const { doc } = fakeDocument(false)
    await expect(writeClipboardText({ document: doc }, "x")).resolves.toBe(false)
  })
})
