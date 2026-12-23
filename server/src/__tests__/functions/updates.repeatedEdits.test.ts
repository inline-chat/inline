import { describe, expect, spyOn, test } from "bun:test"
import { GetUpdatesResult as GetUpdatesResultMessage, type GetUpdatesResult, type Update } from "@inline-chat/protocol/core"
import { editMessage } from "@in/server/functions/messages.editMessage"
import { sendMessage } from "@in/server/functions/messages.sendMessage"
import {
  GET_UPDATES_COMPATIBILITY_PAGE_TARGET_BYTES,
  getUpdates,
} from "@in/server/functions/updates.getUpdates"
import { RealtimeUpdates } from "@in/server/realtime/message"
import { setupTestLifecycle, testUtils } from "../setup"

const EDITS = 80

/** Markdown like an agent's long answer; no two paragraphs are the same. */
const agentText = (length: number, salt: string): string => {
  let text = ""
  for (let part = 1; text.length < length; part += 1) {
    const noise = Array.from({ length: 24 }, (_, i) =>
      Bun.hash(`${salt}:${part}:${i}`).toString(36).slice(0, 3 + (i % 7))).join(" ")
    text += `${part}. **Step ${part}** ${noise}.\n\n`
  }
  return text.slice(0, length)
}

const messageOf = (update: Update) => {
  const body = update.update
  if (body.oneofKind === "newMessage") return body.newMessage.message
  if (body.oneofKind === "editMessage") return body.editMessage.message
  return undefined
}

const bytes = (page: GetUpdatesResult) => GetUpdatesResultMessage.toBinary(page).length

const setup = async (key: string) => {
  const { users, space } = await testUtils.createSpaceWithMembers(`Edits ${key}`, [
    `edits-${key}-author@example.com`,
    `edits-${key}-viewer@example.com`,
  ])
  const [author, viewer] = users
  const chat = await testUtils.createChat(space.id, `Edits ${key}`, "thread", true)
  if (!chat) throw new Error("Chat creation failed")
  const peer = { type: { oneofKind: "chat" as const, chat: { chatId: BigInt(chat.id) } } }
  const context = testUtils.functionContext({ userId: author.id, sessionId: 1 })
  return {
    send: async (message: string) => {
      const { updates } = await sendMessage({ peerId: peer, message, parseMarkdown: true }, context)
      const id = updates.map((update) => messageOf(update)?.id).find((value) => value !== undefined)
      if (id === undefined) throw new Error("sendMessage returned no message")
      return id
    },
    edit: (messageId: bigint, text: string) =>
      editMessage({ messageId, peer, text, parseMarkdown: true }, context),
    page: (startSeq: bigint) =>
      getUpdates({
        bucket: { type: { oneofKind: "chat", chat: { peerId: peer } } },
        startSeq, seqEnd: 0n, totalLimit: 1000, limit: 100,
      }, testUtils.functionContext({ userId: viewer.id, sessionId: 2 })),
  }
}

type Fixture = Awaited<ReturnType<typeof setup>>

const catchUp = async (fixture: Fixture, startSeq = 0n) => {
  const pages: GetUpdatesResult[] = []
  let cursor = startSeq
  for (let count = 0; count < 400; count += 1) {
    const page = await fixture.page(cursor)
    expect(page.updates.map((update) => BigInt(update.seq ?? 0)))
      .toEqual(Array.from({ length: Number(page.seq - cursor) }, (_, i) => cursor + BigInt(i) + 1n))
    pages.push(page)
    cursor = page.seq
    if (page.final) return { pages }
  }
  throw new Error("catch-up did not finish")
}

describe("getUpdates with a message edited many times", () => {
  setupTestLifecycle()

  const streamed = async (key: string, length: number) => {
    const fixture = await setup(key)
    const finalText = agentText(length, key)
    // As an agent streams: the text grows with each edit.
    const id = await fixture.send(finalText.slice(0, Math.ceil(length / (EDITS + 1))))
    for (let edit = 2; edit <= EDITS + 1; edit += 1) {
      await fixture.edit(id, finalText.slice(0, Math.ceil((length * edit) / (EDITS + 1))))
    }
    return { fixture, id }
  }

  const withoutPushes = async (run: () => Promise<void>) => {
    const push = spyOn(RealtimeUpdates, "pushToUser").mockImplementation(async () => {})
    try {
      await run()
    } finally {
      push.mockRestore()
    }
  }

  test("sends a streamed answer twice, as it was sent and as it is now, and accounts for every edit", () =>
    withoutPushes(async () => {
      const { fixture, id } = await streamed("4k", 4_000)
      const { pages } = await catchUp(fixture)
      expect(pages).toHaveLength(1)
      const updates = pages[0]!.updates
      expect(updates.map((update) => update.update.oneofKind)).toEqual([
        "newMessage", ...Array<"chatSkipPts">(EDITS - 1).fill("chatSkipPts"), "editMessage",
      ])
      expect(messageOf(updates.at(-1)!)?.id).toBe(id)
      expect(messageOf(updates[0]!)).toEqual(messageOf(updates.at(-1)!))
      // One copy each was 361,673 bytes.
      expect(bytes(pages[0]!)).toBeLessThan(20_000)
    }), 60_000)

  test("needs one page for a 60 KB answer edited 80 times", () =>
    withoutPushes(async () => {
      const { pages } = await catchUp((await streamed("60k", 60_000)).fixture)
      expect(pages).toHaveLength(1)
    }), 120_000)

  test("keeps the last edit of each message when two are edited in turns", () =>
    withoutPushes(async () => {
      const fixture = await setup("turns")
      const [first, second] = [await fixture.send("one"), await fixture.send("two")]
      for (const round of [1, 2]) {
        await fixture.edit(first, `one ${round}`)
        await fixture.edit(second, `two ${round}`)
      }
      const { pages } = await catchUp(fixture)
      expect(pages.flatMap((page) => page.updates).map((update) => [update.update.oneofKind, messageOf(update)?.id]))
        .toEqual([
          ["newMessage", first], ["newMessage", second],
          ["chatSkipPts", undefined], ["chatSkipPts", undefined],
          ["editMessage", first], ["editMessage", second],
        ])
    }))

  test("every cut page carries the final text of each message it moves past", () =>
    withoutPushes(async () => {
      const fixture = await setup("cut")
      const ids: bigint[] = []
      for (let index = 0; index < 14; index += 1) ids.push(await fixture.send(`draft ${index}`))
      // seq → message, as the journal has it: 14 sends, then three rounds of edits.
      const target = [...ids]
      for (let round = 1; round <= 3; round += 1) {
        for (const [index, id] of ids.entries()) {
          await fixture.edit(id, `r${round} ` + agentText(90_000, `cut${index}`))
          target.push(id)
        }
      }
      const { pages } = await catchUp(fixture)
      expect(pages.length).toBeGreaterThan(1)
      let from = 0
      for (const page of pages) {
        expect(bytes(page)).toBeLessThanOrEqual(GET_UPDATES_COMPATIBILITY_PAGE_TARGET_BYTES)
        const through = Number(page.seq)
        const carried = new Map(page.updates.flatMap((update) => {
          const message = messageOf(update)
          return message ? [[message.id, message.message ?? ""] as const] : []
        }))
        for (const id of new Set(target.slice(from, through))) {
          expect(carried.get(id)?.startsWith("r3 ")).toBe(true)
        }
        from = through
      }
      expect(from).toBe(target.length)
      // A message sent in these pages is still announced once, as a newMessage.
      expect(pages.flatMap((page) => page.updates).filter((update) => update.update.oneofKind === "newMessage")
        .map((update) => messageOf(update)!.id)).toEqual(ids)
    }), 120_000)
})
