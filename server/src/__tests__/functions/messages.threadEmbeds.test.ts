import { afterAll, afterEach, describe, expect, spyOn, test } from "bun:test"
import { MessageEntity_Type, type Block, type BlockContent, type Message } from "@inline-chat/protocol/core"
import { editMessage } from "@in/server/functions/messages.editMessage"
import { sendMessage } from "@in/server/functions/messages.sendMessage"
import { setupTestLifecycle, testUtils } from "@in/server/__tests__/setup"
import { encodeBotRichMessage } from "@in/server/controllers/bot/richContent"
import { validateBlockContent, validateTopLevelSpanOrder } from "@in/server/modules/message/blockContent"
import * as threadLinks from "@in/server/modules/threadGraph/links"
import { trackBackgroundWork } from "../background"

const background = trackBackgroundWork()
const trackedMessageLinks = background.wrap(threadLinks.replaceMessageThreadLinks)
const graphWork = spyOn(threadLinks, "replaceMessageThreadLinks").mockImplementation(trackedMessageLinks)
afterEach(() => background.drain())
afterAll(() => graphWork.mockRestore())

setupTestLifecycle()

const chatPeer = (chatId: number) => ({ type: { oneofKind: "chat" as const, chat: { chatId: BigInt(chatId) } } })

async function threads(name: string) {
  const { space, users } = await testUtils.createSpaceWithMembers(name, [`${name.replaceAll(" ", "-").toLowerCase()}@example.com`])
  const user = users[0]!
  const source = await testUtils.createChat(space.id, "Source", "thread", true, user.id)
  const target = await testUtils.createChat(space.id, "Planning", "thread", true, user.id)
  if (!source || !target) throw new Error("Failed to create embed test threads")
  return { space, user, source, target, context: testUtils.functionContext({ userId: user.id, sessionId: 1 }) }
}

describe("thread embeds", () => {
  test("a thread link alone in its paragraph becomes a card; one inside a sentence stays a link", async () => {
    const { source, target, context } = await threads("Embed markdown")
    const message = sentMessage(await sendMessage({
      peerId: chatPeer(source.id),
      message: `Where it stands:\n\n[Planning](inline://chat/${target.id})\n\nAlso see [Planning](inline://chat/${target.id}) later.`,
      parseMarkdown: true,
    }, context))

    const blocks = message?.blockContent?.blocks ?? []
    expect(blocks.map((block) => block.kind.oneofKind)).toEqual(["paragraph", "embed", "paragraph"])
    const embed = embedOf(blocks[1])
    expect(embed.target.oneofKind === "thread" && embed.target.thread.chatId).toBe(BigInt(target.id))
    expect(slice(message, embed.text!)).toBe("Planning")
    // Older clients keep a working link: the THREAD entity still covers the card's text.
    const threadEntities = (message?.entities?.entities ?? []).filter((entity) => entity.type === MessageEntity_Type.THREAD)
    expect(threadEntities).toHaveLength(2)
    expect(threadEntities[0]?.offset).toBe(embed.text!.offset)
  })

  test("a plain message that is only a thread link becomes a card", async () => {
    const { source, target, context } = await threads("Embed plain")
    const message = sentMessage(await sendMessage({
      peerId: chatPeer(source.id),
      message: "Planning",
      entities: {
        entities: [{
          type: MessageEntity_Type.THREAD,
          offset: 0n,
          length: 8n,
          entity: { oneofKind: "thread", thread: { chatId: BigInt(target.id) } },
        }],
      },
    }, context))
    expect(message?.blockContent?.blocks.map((block) => block.kind.oneofKind)).toEqual(["embed"])
  })

  test("a plain message with more than the link has no card", async () => {
    const { source, target, context } = await threads("Embed plain sentence")
    const message = sentMessage(await sendMessage({
      peerId: chatPeer(source.id),
      message: "see Planning",
      entities: {
        entities: [{
          type: MessageEntity_Type.THREAD,
          offset: 4n,
          length: 8n,
          entity: { oneofKind: "thread", thread: { chatId: BigInt(target.id) } },
        }],
      },
    }, context))
    expect(message?.blockContent).toBeUndefined()
  })

  test("a lone link to a thread named by title becomes a card for the resolved thread", async () => {
    const { space, source, target, context } = await threads("Embed title")
    const message = sentMessage(await sendMessage({
      peerId: chatPeer(source.id),
      message: `[Planning](inline://thread?space_id=${space.id}&title=Planning)`,
      parseMarkdown: true,
    }, context))
    const embed = embedOf(message?.blockContent?.blocks[0])
    expect(embed.target.oneofKind === "thread" && embed.target.thread.chatId).toBe(BigInt(target.id))
  })

  test("an edit that leaves the link alone on its line makes the card", async () => {
    const { source, target, context } = await threads("Embed edit")
    const sent = sentMessage(await sendMessage({
      peerId: chatPeer(source.id),
      message: `see [Planning](inline://chat/${target.id})`,
      parseMarkdown: true,
    }, context))
    expect(sent?.blockContent?.blocks.map((block) => block.kind.oneofKind)).toEqual(["paragraph"])

    const result = await editMessage({
      messageId: sent!.id,
      peer: chatPeer(source.id),
      text: `see\n\n[Planning](inline://chat/${target.id})`,
      parseMarkdown: true,
    }, context)
    const update = result.updates[0]
    const edited = update?.update.oneofKind === "editMessage" ? update.update.editMessage.message : undefined
    expect(edited?.blockContent?.blocks.map((block) => block.kind.oneofKind)).toEqual(["paragraph", "embed"])
  })

  test("validation keeps embeds top-level, with text and a real target", () => {
    const text = "Planning"
    const embed = (chatId: bigint, length = 8n): Block => ({
      kind: {
        oneofKind: "embed",
        embed: { text: { offset: 0n, length }, target: { oneofKind: "thread", thread: { chatId } } },
      },
    })
    expect(() => validateBlockContent(text, { blocks: [embed(42n)] })).not.toThrow()
    expect(() => validateBlockContent(text, { blocks: [embed(0n)] })).toThrow("Invalid embed thread")
    expect(() => validateBlockContent(text, { blocks: [embed(42n, 0n)] })).toThrow("Block text is required")
    expect(() => validateBlockContent(text, {
      blocks: [{ kind: { oneofKind: "quote", quote: { children: [embed(42n)] } } }],
    })).toThrow("Embeds must be top-level blocks")
    const missingTarget: BlockContent = {
      blocks: [{ kind: { oneofKind: "embed", embed: { text: { offset: 0n, length: 8n }, target: { oneofKind: undefined } } } }],
    }
    expect(() => validateBlockContent(text, missingTarget)).toThrow("Missing embed target")
    expect(() => validateTopLevelSpanOrder({
      blocks: [embed(42n), { kind: { oneofKind: "paragraph", paragraph: { offset: 0n, length: 8n } } }],
    })).toThrow("Block text spans overlap or are out of order")
  })

  test("bots read an embed as its thread id and fallback text", () => {
    const encoded = encodeBotRichMessage({
      text: "Planning",
      blockContent: {
        blocks: [{
          kind: {
            oneofKind: "embed",
            embed: { text: { offset: 0n, length: 8n }, target: { oneofKind: "thread", thread: { chatId: 42n } } },
          },
        }],
      },
    })
    expect(encoded?.blocks).toEqual([{ type: "embed", text: "Planning", chat_id: 42 }])
  })
})

function sentMessage(result: Awaited<ReturnType<typeof sendMessage>>): Message | undefined {
  for (const update of result.updates) {
    if (update.update.oneofKind === "newMessage") return update.update.newMessage?.message
  }
  return undefined
}

function embedOf(block: Block | undefined) {
  if (block?.kind.oneofKind !== "embed") throw new Error(`Expected an embed, got ${block?.kind.oneofKind}`)
  return block.kind.embed
}

function slice(message: Message | undefined, range: { offset: bigint; length: bigint }): string {
  return (message?.message ?? "").slice(Number(range.offset), Number(range.offset + range.length))
}
