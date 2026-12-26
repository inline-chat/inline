import { Method, RpcError_Code, type RpcCall } from "@inline-chat/protocol/core"
import { expect, it } from "vitest"
import type { DemoModelMessage } from "./demo-content"
import { DemoServerModel } from "./demo-server-model"
import { createTeamAccount } from "./demo-team"
import { chatInputPeer } from "./server-model"

it("the team demo has a link preview of the viewer's own, which goes once", () => {
  const account = createTeamAccount({ scale: "team", seed: 1, anchor: 1_800_000_000 })
  const server = new DemoServerModel(account, { now: () => 1_800_000_000 })
  for (const plan of account.chats) server.installChat(plan)
  const session = server.connect(() => {})
  const call = (input: RpcCall["input"]) => server.handleRpc(session.id, Method.UNSPECIFIED, input)
  const chatId = account.chats.find((chat) => chat.title === "Onboarding flow")!.id
  const last = [...server.chats.get(chatId)!.messages.values()].find((message) => (message as DemoModelMessage).extras?.attachments)!
  const attachments = () => server.encodeDemoMessage(server.chats.get(chatId)!.messages.get(last.id)!).attachments?.attachments ?? []
  const [preview] = attachments()
  expect(preview?.attachment.oneofKind).toBe("urlPreview")
  const remove: RpcCall["input"] = {
    oneofKind: "deleteMessageAttachment",
    deleteMessageAttachment: { peerId: chatInputPeer(chatId), messageId: last.id, attachmentId: preview!.id },
  }
  expect(call(remove)).toHaveProperty("result")
  expect(attachments()).toEqual([])
  expect(call(remove)).toMatchObject({ error: { code: RpcError_Code.BAD_REQUEST } })
})
