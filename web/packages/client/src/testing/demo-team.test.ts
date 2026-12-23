import { GetChatsInput, Method } from "@inline-chat/protocol/core"
import { describe, expect, it } from "vitest"
import { createDemoAccount } from "./demo-account"
import { extrasOf } from "./demo-content"
import { DemoServerModel } from "./demo-server-model"

const ANCHOR = 1_800_000_000
const account = createDemoAccount({ seed: 1, scale: "team", anchor: ANCHOR })

describe("the team account", () => {
  it("holds together: authors are members, dates ascend, entities lie inside their text", () => {
    for (const chat of account.chats) {
      let last = 0n
      for (let id = 1n; id <= BigInt(chat.count); id += 1n) {
        const message = account.messageAt(chat, id)
        const where = `${chat.title || chat.peerUserId} ${id}`
        expect(chat.participants, where).toContain(message.fromId)
        for (const reaction of message.reactions) expect(chat.participants, where).toContain(reaction.userId)
        expect(message.date >= last, where).toBe(true)
        expect(message.date <= BigInt(ANCHOR), where).toBe(true)
        if (message.replyToMsgId != null) expect(message.replyToMsgId >= 1n && message.replyToMsgId < id, where).toBe(true)
        for (const entity of extrasOf(message)?.entities ?? []) {
          expect(Number(entity.offset + entity.length), where).toBeLessThanOrEqual(message.text.length)
        }
        last = message.date
      }
      expect(last, chat.title).toBe(BigInt(chat.lastDate))
    }
  })

  it("is served with its emoji, its reply thread and what is unread", () => {
    const server = new DemoServerModel(account, { now: () => ANCHOR })
    for (const plan of account.chats) server.installChat(plan)
    const outcome = server.handleRpc(server.connect(() => undefined).id, Method.UNSPECIFIED, {
      oneofKind: "getChats",
      getChats: GetChatsInput.create({}),
    })
    if (!("result" in outcome) || outcome.result.oneofKind !== "getChats") throw new Error("getChats failed")
    const { chats, dialogs } = outcome.result.getChats
    const launch = chats.find((chat) => chat.title === "Launch week")!
    expect(launch.emoji).toBe("🚀")
    expect(dialogs.find((dialog) => dialog.chatId === launch.id)?.unreadCount).toBe(2)
    expect(chats.find((chat) => chat.title === "Pricing page copy")?.parentChatId).toBe(launch.id)
  })
})
