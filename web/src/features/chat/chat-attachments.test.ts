import type { ChatID, UserID } from "@inline/ids"
import { computed, signal } from "@inline/reactive"
import { describe, expect, it } from "vitest"
import type { AttachmentDrafts, ComposerAttachments, PendingAttachment } from "../composer/attachments"
import type { AttachmentsChunk } from "./attachments-chunk"
import { SessionAttachments } from "./chat-attachments"

const chat = "5" as ChatID

/** A session whose attachments model arrives (or fails to) when the test says, and takes files up to `limit` bytes. */
const open = (limit = 100) => {
  const items = signal<readonly PendingAttachment[]>([])
  const sent: string[] = []
  const inner = {
    chatId: chat,
    items,
    hasAttachments: computed(() => items.get().length > 0),
    notice: signal<string | null>(null),
    add: (files: readonly Blob[]) =>
      items.set([...items.peek(), ...files.filter((file) => file.size <= limit).map((file) => ({ fileName: (file as File).name }) as PendingAttachment)]),
    wrapSend: (textSend: (request: unknown) => unknown) => async (request: { kind: string; text: string }) => {
      if (request.kind !== "send" || items.peek().length === 0) return await textSend(request)
      sent.push(`${items.peek().map((item) => item.fileName).join("+")}: ${request.text}`)
      items.set([])
      return { status: "accepted" as const }
    },
  } as unknown as ComposerAttachments
  const drafts = { forChat: () => inner, move: () => {}, waiting: false, dispose: () => {} } satisfies AttachmentDrafts
  const value = signal<AttachmentsChunk | undefined>(undefined)
  let settle: (chunk: AttachmentsChunk | undefined) => void = () => {}
  const failed: number[] = []
  const session = new SessionAttachments({
    chunk: { value, load: () => new Promise((resolve) => (settle = resolve)) },
    client: {} as never,
    userId: "1" as UserID,
    onLoadFailed: (files) => void failed.push(files.length),
  })
  const lazy = session.forChat(chat)
  const send = lazy.wrapSend(async (request) => {
    sent.push(request.text)
    return { status: "accepted" }
  })
  return {
    lazy,
    sent,
    failed,
    send: (text: string, kind: "send" | "edit" = "send") => Promise.resolve(send({ kind, text } as never)),
    arrive: () => settle({ createAttachmentDrafts: () => drafts, attachmentSendErrorText: () => null } as unknown as AttachmentsChunk),
    fail: () => settle(undefined),
  }
}

const file = (name: string, bytes = 1) => new File(["x".repeat(bytes)], name)

describe("files handed over while the attachments model loads", () => {
  it("go with the message sent meanwhile, not with the next one", async () => {
    const t = open()
    t.lazy.add([file("cat.png")])
    // The picture is on its way to the strip: Send is enabled for it alone, and waits.
    expect(t.lazy.hasAttachments.peek()).toBe(true)
    const sending = t.send("look")
    t.lazy.add([file("dog.png")])
    await Promise.resolve()
    expect(t.sent).toEqual([])
    t.arrive()
    expect(await sending).toEqual({ status: "accepted" })
    expect(t.sent).toEqual(["cat.png+dog.png: look"])
    expect(t.lazy.hasAttachments.peek()).toBe(false)
    await t.send("and a text")
    expect(t.sent.at(-1)).toBe("and a text")
  })

  it("hold up no edit, and nothing in a chat without files", async () => {
    const t = open()
    await t.send("plain")
    t.lazy.add([file("cat.png")])
    await t.send("edited", "edit")
    expect(t.sent).toEqual(["plain", "edited"])
  })

  it("that cannot be taken keep the message in the composer", async () => {
    const t = open(10)
    t.lazy.add([file("huge.mov", 11)])
    const sending = t.send("look")
    t.arrive()
    expect(await sending).toEqual({ status: "rejected", reason: "attachmentFailed" })
    expect(t.sent).toEqual([])
    expect(t.lazy.hasAttachments.peek()).toBe(false)
  })

  it("are reported when the model does not load, the message stays, and the next file tries again", async () => {
    const t = open()
    t.lazy.add([file("cat.png")])
    const sending = t.send("look")
    t.fail()
    expect(await sending).toEqual({ status: "rejected", reason: "attachmentFailed" })
    expect(t.failed).toEqual([1])
    expect(t.lazy.hasAttachments.peek()).toBe(false)

    t.lazy.add([file("cat.png")])
    const again = t.send("look")
    t.arrive()
    expect(await again).toEqual({ status: "accepted" })
    expect(t.sent).toEqual(["cat.png: look"])
  })
})
