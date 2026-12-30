import { RpcError_Code, Update, type MessageAttachment } from "@inline-chat/protocol/core"
import type { MessageRow } from "@inline/core-protocol"
import { chatId, messageId, spaceId } from "@inline/ids"
import { afterEach, describe, expect, it } from "vitest"
import { chatPeer } from "../../testing/server-model/protocol"
import { ModelHost } from "./model-host"

/** Taking the link preview off one's own message, and a site's off for a space, through the real host. */

const chat = chatId(10)
const running: ModelHost[] = []
afterEach(async () => {
  for (const host of running.splice(0)) await host.dispose()
})

const attached = (attachment: MessageAttachment) => [
  Update.create({
    update: { oneofKind: "messageAttachment", messageAttachment: { chatId: 10n, messageId: 1n, peerId: chatPeer(10n), attachment } },
  }),
]

const boot = async () => {
  const mh = new ModelHost()
  running.push(mh)
  mh.model.addUser(3n, "Bo")
  mh.model.addChat({ id: 10n, title: "Checkout", participants: [3n] })
  mh.model.postMessage({ chatId: 10n, fromId: 1n, text: "https://example.com" })
  await mh.seedDisk()
  await mh.start()
  mh.ui.subscribeTo(2, { kind: "chatWindow", chatId: chat, anchor: "latest" })
  await mh.synced()
  await mh.transport.pushUpdates(
    attached({ id: 70n, attachment: { oneofKind: "urlPreview", urlPreview: { id: 7n, url: "https://example.com", title: "Example" } } }),
  )
  const row = () => (mh.ui.rows(2) as MessageRow[])[0]
  await mh.until(() => row()?.attachments?.length === 1, "the preview")
  return { mh, row }
}

describe("removing a link preview", () => {
  it("asks the server once, and takes it off with the answer", async () => {
    const { mh, row } = await boot()
    mh.respond = (_method, input) =>
      input.oneofKind === "deleteMessageAttachment"
        ? { result: { oneofKind: "deleteMessageAttachment", deleteMessageAttachment: { updates: attached({ id: 70n, attachment: { oneofKind: undefined } }) } } }
        : undefined
    mh.intent("r", { kind: "removeLinkPreview", chatId: chat, messageId: messageId(1), attachmentId: "70" as never })
    expect((await mh.final("r")).status).toBe("confirmed")
    await mh.synced()
    expect(row()?.attachments).toBeUndefined()
    const sent = mh.extraRpcs.flatMap(({ input }) => (input.oneofKind === "deleteMessageAttachment" ? [input.deleteMessageAttachment] : []))
    expect(sent).toMatchObject([{ messageId: 1n, attachmentId: 70n }])
  })

  it("keeps it when the server refuses", async () => {
    const { mh, row } = await boot()
    mh.respond = (_method, input) =>
      input.oneofKind === "deleteMessageAttachment" ? { error: { code: RpcError_Code.BAD_REQUEST, message: "no" } } : undefined
    mh.intent("r", { kind: "removeLinkPreview", chatId: chat, messageId: messageId(1), attachmentId: "70" as never })
    expect((await mh.final("r")).status).toBe("rejected")
    expect(row()?.attachments).toHaveLength(1)
  })
})

it("turns a site's previews off for the space, and the message's goes with the answer", async () => {
  const { mh, row } = await boot()
  mh.respond = (_method, input) =>
    input.oneofKind === "addSpaceUrlPreviewExclusion"
      ? { result: { oneofKind: "addSpaceUrlPreviewExclusion", addSpaceUrlPreviewExclusion: { updates: attached({ id: 70n, attachment: { oneofKind: undefined } }) } } }
      : undefined
  mh.intent("x", { kind: "excludeLinkPreviews", spaceId: spaceId(9), host: "example.com", chatId: chat, messageId: messageId(1) })
  expect((await mh.final("x")).status).toBe("confirmed")
  await mh.synced()
  expect(row()?.attachments).toBeUndefined()
  const sent = mh.extraRpcs.flatMap(({ input }) => (input.oneofKind === "addSpaceUrlPreviewExclusion" ? [input.addSpaceUrlPreviewExclusion] : []))
  expect(sent).toMatchObject([{ spaceId: 9n, host: "example.com", messageId: 1n, peerId: { type: { oneofKind: "chat" } } }])
})
