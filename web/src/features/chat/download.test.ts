import type { MediaContent, MediaResource, MessageRowId } from "@inline/core-protocol"
import type { ChatID, MessageID } from "@inline/ids"
import { signal } from "@inline/reactive"
import { describe, expect, it } from "vitest"
import { FileDownloads, mediaFileName } from "./download"

const id = "42" as MessageID

describe("mediaFileName", () => {
  it("keeps a document's name, made safe, and names media that has none by kind and message", () => {
    const doc = { kind: "document", document: { fileName: "q3/report‮fdp.exe", mimeType: "application/pdf", size: 1 } } as MediaContent
    expect(mediaFileName(doc, id)).toBe("q3_reportfdp.exe")
    expect(mediaFileName({ kind: "photo", photo: { format: "png" } } as MediaContent, id)).toBe("photo-42.png")
    expect(mediaFileName({ kind: "photo", photo: {} } as MediaContent, id)).toBe("photo-42.jpg")
    expect(mediaFileName({ kind: "video", video: {} } as MediaContent, id)).toBe("video-42.mp4")
    expect(mediaFileName({ kind: "voice", voice: { mimeType: "audio/ogg; codecs=opus" } } as MediaContent, id)).toBe("voice-42.ogg")
    expect(mediaFileName({ kind: "voice", voice: { mimeType: "audio/x-m4a" } } as MediaContent, id)).toBe("voice-42.m4a")
    expect(mediaFileName({ kind: "voice", voice: { mimeType: "audio/../../x" } } as MediaContent, id)).toBe("voice-42.ogg")
  })
})

describe("FileDownloads", () => {
  const row = "5:1" as MessageRowId
  const doc = (fileName: string) => ({ kind: "document", document: { id: "f1", fileName, mimeType: "application/pdf", size: 3 } }) as never
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

  const setup = () => {
    /** What the core was asked for, and what it says now. */
    const asked: { query: unknown; resource: ReturnType<typeof signal<unknown>>; open: boolean }[] = []
    const saved: string[] = []
    const toasts: unknown[] = []
    const later: (() => void)[] = []
    const downloads = new FileDownloads({
      client: {
        subscribe: (query: unknown) => {
          const file = { query, resource: signal<unknown>(undefined), open: true }
          asked.push(file)
          return { resource: file.resource, unsubscribe: () => void (file.open = false) } as never
        },
      },
      target: (rowId) => (rowId === row ? { chatId: "5" as ChatID, messageId: "1" as MessageID } : undefined),
      save: (blob, name) => void saved.push(`${name}:${blob.size}`),
      toast: (toast) => void toasts.push(toast),
      later: (fn) => void later.push(fn),
    })
    const says = (resource: Partial<MediaResource>) => asked.at(-1)!.resource.set({ kind: "media", ...resource })
    return { downloads, asked, saved, toasts, says, later }
  }

  it("asks the core for the file, shows how far it is, and saves it once under a safe name", async () => {
    const { downloads, asked, saved, says, later } = setup()
    downloads.start(row, doc("invoice\u202Efdp.exe/../x"))
    expect(asked[0]?.query).toEqual({ kind: "media", media: { kind: "message", chatId: "5", messageId: "1" }, priority: "opened" })
    expect(downloads.progress(row)).toBeUndefined()
    says({ state: "queued", totalBytes: 3 })
    expect(downloads.progress(row)).toEqual({ received: 0, total: 3 })
    // Asked again meanwhile: the same download.
    downloads.start(row, doc("again.pdf"))
    says({ state: "downloading", receivedBytes: 2, totalBytes: 3 })
    expect(downloads.progress(row)).toEqual({ received: 2, total: 3 })
    says({ state: "ready", blob: new Blob(["abc"]) })
    await settle()
    // Bidi controls gone, path separators replaced.
    expect(saved).toEqual(["invoicefdp.exe_.._x:3"])
    expect(downloads.progress(row)).toBeUndefined()
    // Held while the browser copies it: the core may remove what nobody holds.
    expect(asked.map((file) => file.open)).toEqual([true])
    later[0]!()
    await settle()
    expect(asked.map((file) => file.open)).toEqual([false])
  })

  it("saves a file that is on the device without showing progress", async () => {
    const { downloads, saved, says } = setup()
    downloads.start(row, doc("a.pdf"))
    says({ state: "absent" })
    says({ state: "ready", blob: new Blob(["abc"]) })
    expect(downloads.progress(row)).toBeUndefined()
    await settle()
    expect(saved).toEqual(["a.pdf:3"])
  })

  it("canceled, saves nothing and says nothing, and can be asked for again", async () => {
    const { downloads, asked, saved, toasts, says } = setup()
    downloads.start(row, doc("a.pdf"))
    says({ state: "downloading", receivedBytes: 1, totalBytes: 3 })
    downloads.cancel(row)
    await settle()
    expect([downloads.progress(row), asked[0]?.open, saved, toasts]).toEqual([undefined, false, [], []])
    downloads.start(row, doc("a.pdf"))
    says({ state: "ready", blob: new Blob(["abc"]) })
    await settle()
    expect(saved).toEqual(["a.pdf:3"])
  })

  it("says so when the file cannot be had, and asks nothing for a row still sending", async () => {
    const { downloads, asked, saved, toasts, says } = setup()
    downloads.start(row, doc("a.pdf"))
    says({ state: "failed" })
    await settle()
    expect(saved).toEqual([])
    expect(toasts).toEqual([expect.objectContaining({ title: "Couldn't download the file", tone: "error" })])
    downloads.start("5:r9" as MessageRowId, doc("b.pdf"))
    expect(asked).toHaveLength(1)
  })

  it("stops them all when the session ends", async () => {
    const { downloads, asked, saved, toasts } = setup()
    downloads.start(row, doc("a.pdf"))
    downloads.dispose()
    await settle()
    expect([asked[0]?.open, saved, toasts]).toEqual([false, [], []])
  })
})
