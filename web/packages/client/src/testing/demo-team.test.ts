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

  it("is written in working hours, a few messages at a time", () => {
    // A Wednesday afternoon, wherever the test runs.
    const now = new Date(2027, 0, 13, 16).getTime() / 1_000
    const team = createDemoAccount({ seed: 1, scale: "team", anchor: now })
    let older = 0
    let atNight = 0
    let grouped = 0
    for (const chat of team.chats) {
      let last: { fromId: bigint; date: bigint } | undefined
      const messages = Array.from({ length: chat.count }, (_, index) => team.messageAt(chat, BigInt(index + 1)))
      for (const message of messages) {
        const at = new Date(Number(message.date) * 1_000)
        older += 1
        if (at.getHours() < 7 || at.getHours() >= 23) atNight += 1
        if (last?.fromId === message.fromId && message.date - last.date <= 300n) grouped += 1
        if (message.text.startsWith("I'll be offline from four")) expect(at.getHours()).toBeLessThan(16)
        last = message
      }
      // Any one of them is the same without the others.
      const again = createDemoAccount({ seed: 1, scale: "team", anchor: now })
      expect(again.messageAt(chat, BigInt(Math.ceil(chat.count / 2)))).toEqual(messages[Math.ceil(chat.count / 2) - 1])
    }
    expect(older).toBeGreaterThan(2_000)
    expect(atNight / older).toBeLessThan(0.02)
    expect(grouped / older).toBeGreaterThan(1 / 3)
  })

  it("has chats that were closed or archived, each with a conversation of its own", () => {
    const archive = account.chats.filter((chat) => chat.archived)
    const closed = account.chats.filter((chat) => !chat.open && !chat.archived)
    expect(archive.length).toBeGreaterThanOrEqual(6)
    expect(closed.length).toBeGreaterThanOrEqual(5)
    for (const chats of [archive, closed]) {
      expect(chats.some((chat) => chat.peerUserId != null)).toBe(true)
      expect(new Set(chats.flatMap((chat) => chat.spaceId ?? [])).size).toBe(2)
    }
    const texts = [...archive, ...closed].flatMap((chat) => {
      // Closed and put away with nothing left to read.
      expect(chat.readMaxId).toBe(BigInt(chat.count))
      return [0, 1, 2].map((back) => account.messageAt(chat, BigInt(chat.count - back)).text)
    })
    expect(new Set(texts).size).toBe(texts.length)
  })

  it("shows every kind of content, an unread mention of the account among them", () => {
    const seen = new Set<string>()
    for (const chat of account.chats) {
      if (chat.pins?.length) seen.add("pinned")
      for (let id = 1n; id <= BigInt(chat.count); id += 1n) {
        const message = account.messageAt(chat, id)
        const extras = extrasOf(message)
        seen.add(extras?.media?.kind ?? "text")
        if (message.editDate) seen.add("edited")
        if (extras?.fwdFrom) {
          const from = extras.fwdFrom.fromPeerId?.type
          const source = account.chats.find((plan) => from?.oneofKind === "chat" && plan.id === from.chat.chatId)!
          const original = account.messageAt(source, extras.fwdFrom.fromMessageId)
          expect([message.text, extras.fwdFrom.fromId]).toEqual([original.text, original.fromId])
          expect(original.date < message.date).toBe(true)
          seen.add("forward")
        }
        if (extras?.attachments) seen.add("link preview")
        if (extras?.actions) seen.add("buttons")
        if (extras?.blockContent?.blocks.some((block) => block.kind.oneofKind === "form")) seen.add("form")
        if (/^[\u0590-\u06ff]/.test(message.text)) seen.add("right to left")
        const mentioned = extras?.entities?.some(({ entity }) => entity.oneofKind === "mention" && entity.mention.userId === account.selfUserId)
        if (mentioned && id > chat.readMaxId) seen.add("unread mention")
      }
    }
    expect(Array.from(seen).sort()).toEqual(
      ["buttons", "document", "edited", "form", "forward", "link preview", "photo", "pinned", "right to left", "text", "unread mention", "video", "voice"],
    )
  })

  it("is somebody's, with a name of their own, and serves its pins and previews", () => {
    const server = new DemoServerModel(account, { now: () => ANCHOR })
    for (const plan of account.chats) server.installChat(plan)
    expect(server.demoUser(account.selfUserId)).toMatchObject({ firstName: "Nora", lastName: "Berg", username: "nora" })
    const launch = account.chats.find((plan) => plan.title === "Launch week")!
    const [pin] = server.pinnedMessageIds(launch.id)
    const wire = server.encodeDemoMessage(server.storedMessage(launch.id, pin!)!)
    expect(wire.attachments?.attachments[0]?.attachment).toMatchObject({ oneofKind: "urlPreview", urlPreview: { title: "Press kit" } })
    // Taken down, it stays down after a reload.
    server.setPinned(launch.id, pin!, false)
    const later = new DemoServerModel(account, { now: () => ANCHOR })
    for (const plan of account.chats) later.installChat(plan)
    later.restore(server.persistedState())
    expect(later.pinnedMessageIds(launch.id)).toEqual([])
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
    const answers = (title: string) => {
      const chat = account.chats.find((plan) => plan.title === title)!
      const messages = Array.from({ length: chat.count }, (_, index) => account.messageAt(chat, BigInt(index + 1)))
      return messages.filter((message) => message.fromId === account.agentUserId).map((message) => message.text)
    }
    expect(answers("Release notes 2.4")[0]).toMatch(/^What changed since 2\.3/)
    expect(answers("Checkout is slow in Safari").at(-1)).toMatch(/^The pull request is open/)
  })
})
