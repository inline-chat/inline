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
    const { chats, dialogs, messages } = outcome.result.getChats
    const launch = chats.find((chat) => chat.title === "Launch week")!
    expect(launch.emoji).toBe("🚀")
    expect(dialogs.find((dialog) => dialog.chatId === launch.id)?.unreadCount).toBe(2)
    const pricing = chats.find((chat) => chat.title === "Pricing page copy")!
    expect(pricing.parentChatId).toBe(launch.id)
    const anchor = server.storedMessage(launch.id, pricing.parentMessageId!)!
    expect(anchor.text).toMatch(/pricing page is approved/)
    expect(server.encodeDemoMessage(anchor).replies).toEqual({ chatId: pricing.id, replyCount: 3, hasUnread: false, recentReplierUserIds: [2n, 1n, 6n] })
    const answers = messages.filter((message) => message.fromId === account.agentUserId).map((message) => message.message)
    expect(answers.some((text) => text?.includes("pull request"))).toBe(true)
  })

  it("has the agent answer what it was asked", () => {
    const answer = (title: string) => {
      const chat = account.chats.find((plan) => plan.title === title)!
      for (let id = BigInt(chat.count); ; id -= 1n) {
        const message = account.messageAt(chat, id)
        if (message.fromId === account.agentUserId) return message.text
      }
    }
    expect(answer("Release notes 2.4")).toMatch(/^What changed since 2\.3/)
    expect(answer("Checkout is slow in Safari")).toMatch(/^The pull request is open/)
  })
})
