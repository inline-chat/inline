import { afterEach, expect, mock, spyOn, test } from "bun:test"
import { MessageEntity_Type, type InputPeer } from "@inline-chat/protocol/core"
import { addReaction } from "@in/server/functions/messages.addReaction"
import { sendMessage } from "@in/server/functions/messages.sendMessage"
import { Notifications } from "@in/server/modules/notifications/notifications"
import { setupTestLifecycle, testUtils } from "../setup"

setupTestLifecycle()
afterEach(() => { mock.restore() })

test("notifications mark the words a message quotes", async () => {
  const [bob, dena] = await Promise.all(["bob", "dena"].map((name) =>
    testUtils.createUser(`quote-${name}-${crypto.randomUUID()}@example.com`)))
  const chat = (await testUtils.createChat(null, "Launch", "thread", false, bob!.id))!
  await Promise.all([bob!, dena!].map((user) => testUtils.addParticipant(chat.id, user.id)))
  const peerId: InputPeer = { type: { oneofKind: "chat", chat: { chatId: BigInt(chat.id) } } }
  const as = (user: { id: number }) => ({ currentUserId: user.id, currentSessionId: 0 })
  const send = async (user: { id: number }, message: string, reply?: { to: bigint; quoted: number }) => {
    const { updates } = await sendMessage({
      peerId,
      message,
      ...(reply
        ? {
            replyToMessageId: reply.to,
            entities: { entities: [{
              type: MessageEntity_Type.BLOCKQUOTE, offset: 0n, length: BigInt(reply.quoted), entity: { oneofKind: undefined },
            }] },
          }
        : {}),
    }, as(user))
    const sent = updates.find(({ update }) => update.oneofKind === "newMessage")?.update
    if (sent?.oneofKind !== "newMessage") throw new Error("message not sent")
    return sent.newMessage.message!.id
  }

  const messagePush = spyOn(Notifications, "prepareSendToUser").mockResolvedValue(async () => {})
  const alertPush = spyOn(Notifications, "sendToUser").mockResolvedValue(undefined)
  const bodies = (calls: [Parameters<typeof Notifications.sendToUser>[0], ...unknown[]][]) =>
    calls.map(([{ payload }]) => "body" in payload ? payload.body : payload.kind)
  const until = async (done: () => boolean) => {
    for (let tries = 0; !done() && tries < 200; tries++) await Bun.sleep(10)
  }

  const plan = await send(dena!, "We should cancel the launch")
  await until(() => messagePush.mock.calls.length === 1)
  const answer = await send(bob!, "We should cancel the launch\nno, absolutely not", { to: plan, quoted: 27 })
  await until(() => messagePush.mock.calls.length === 2)
  expect(bodies(messagePush.mock.calls)[1]).toBe("> We should cancel the launch\nno, absolutely not")

  await addReaction({ messageId: answer, emoji: "👍", peer: peerId }, as(dena!))
  await until(() => alertPush.mock.calls.length === 1)
  expect(bodies(alertPush.mock.calls)).toEqual([expect.stringContaining('"> We should cancel the launch\nno, absolutely not"')])
})
