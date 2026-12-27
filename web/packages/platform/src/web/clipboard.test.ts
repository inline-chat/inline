import { describe, expect, it } from "vitest"
import { toPngBlob, writeClipboardImage, writeClipboardText, type ClipboardDocument, type ClipboardTextarea, type PngEnv } from "./clipboard"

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
  it("writes the formatting beside the text, and the text alone where that is refused", async () => {
    const { doc } = fakeDocument(true)
    const written: unknown[] = []
    class ClipboardItem {
      constructor(readonly items: Record<string, unknown>) {}
    }
    const env = (refuses: boolean) => ({
      clipboard: {
        writeText: async (text: string) => void written.push(text),
        write: async ([item]: unknown[]) => {
          if (refuses) throw new Error("no")
          written.push(Object.keys((item as ClipboardItem).items))
        },
      },
      ClipboardItem,
      document: doc,
    })
    expect(await writeClipboardText(env(false), "hi", "<b>hi</b>")).toBe(true)
    expect(await writeClipboardText(env(true), "hi", "<b>hi</b>")).toBe(true)
    expect(await writeClipboardText(env(false), "hi")).toBe(true)
    expect(written).toEqual([["text/plain", "text/html"], "hi", "hi"])
  })

  it("promises a text that is on its way inside the click, waits for it where a promise is refused, and is false when it never comes", async () => {
    const { doc } = fakeDocument(true)
    const written: unknown[] = []
    class ClipboardItem {
      constructor(readonly items: Record<string, Blob | Promise<Blob>>) {}
    }
    const env = (refuses: boolean) => ({
      clipboard: {
        writeText: async (text: string) => void written.push(text),
        write: async ([item]: unknown[]) => {
          written.push("write")
          if (refuses) throw new Error("no")
          written.push(await (await (item as ClipboardItem).items["text/plain"]!).text())
        },
      },
      ClipboardItem,
      document: doc,
    })
    let come = (_text: string) => {}
    const copied = writeClipboardText(env(false), new Promise<string>((resolve) => (come = resolve)))
    expect(written).toEqual(["write"])
    come("late")
    expect(await copied).toBe(true)
    expect(await writeClipboardText(env(true), Promise.resolve("again"))).toBe(true)
    expect(written).toEqual(["write", "late", "write", "again"])
    expect(await writeClipboardText(env(false), Promise.reject(new Error("gone")))).toBe(false)
  })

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

describe("writeClipboardImage", () => {
  class Item {
    constructor(readonly items: Record<string, Promise<Blob> | Blob>) {}
    static supports = (type: string): boolean => type === "image/png"
  }

  it("starts the write at once with the PNG promised, and resolves when it lands", async () => {
    const written: unknown[][] = []
    let resolvePng: (blob: Blob) => void = () => {}
    const png = new Promise<Blob>((resolve) => (resolvePng = resolve))
    const env = { clipboard: { write: async (items: unknown[]) => void written.push(items) }, ClipboardItem: Item }
    const copied = writeClipboardImage(env, png)
    // Written before the bytes came: Safari needs the write inside the click.
    expect(written).toHaveLength(1)
    expect(Object.keys((written[0]![0] as Item).items)).toEqual(["image/png"])
    resolvePng(new Blob(["x"], { type: "image/png" }))
    expect(await copied).toBe(true)
  })

  it("says false where images cannot be written or the write is refused", async () => {
    const png = Promise.resolve(new Blob([], { type: "image/png" }))
    expect(await writeClipboardImage({}, png)).toBe(false)
    expect(await writeClipboardImage({ clipboard: { write: async () => {} }, ClipboardItem: class extends Item { static override supports = () => false } }, png)).toBe(false)
    expect(
      await writeClipboardImage(
        { clipboard: { write: () => Promise.reject(new Error("NotAllowedError")) }, ClipboardItem: Item },
        png,
      ),
    ).toBe(false)
  })
})

describe("toPngBlob", () => {
  it("keeps a PNG as it is and draws anything else on a canvas", async () => {
    const png = new Blob(["p"], { type: "image/png" })
    const drawn: unknown[] = []
    let closed = false
    const env: PngEnv = {
      createImageBitmap: async () => ({ width: 3, height: 2, close: () => void (closed = true) }),
      canvas: (width, height) => ({
        getContext: () => ({ drawImage: (image) => void drawn.push([image, width, height]) }),
        convertToBlob: async () => png,
      }),
    }
    expect(await toPngBlob(png, env)).toBe(png)
    expect(drawn).toEqual([])
    expect(await toPngBlob(new Blob(["j"], { type: "image/jpeg" }), env)).toBe(png)
    expect(drawn).toHaveLength(1)
    expect(closed).toBe(true)
  })
})
