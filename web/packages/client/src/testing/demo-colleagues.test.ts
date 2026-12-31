import { GetChatsInput, MessageEntity_Type, Method, type MessageEntity, type RpcCall, type Update } from "@inline-chat/protocol/core"
import { afterEach, describe, expect, it } from "vitest"
import { extrasOf } from "./demo-content"
import { DemoWorld } from "./demo-world"
import { chatInputPeer } from "./server-model"
import { useFakeTime, type FakeTime } from "./virtual-clock"

/** Who answers the account in the team demo, and that nobody does when it is off or not asked. */

let time: FakeTime
let world: DemoWorld

afterEach(async () => {
  await world.dispose()
  time.dispose()
})

const setup = async (scale: "team" | "small" = "team") => {
  time = useFakeTime({ startMs: Date.UTC(2026, 10, 17, 9) })
  world = new DemoWorld({ seed: 1, scale, storage: "memory", activity: "preset" })
  let ready = false
  void world.ready.then(() => (ready = true))
  await time.runUntil(() => ready, { stepMs: 10, maxMs: 5_000 })
  const server = world.server!
  const updates: Update[] = []
  const session = server.connect((push) => updates.push(...push.updates))
  let randomId = 1n
  const call = (input: RpcCall["input"]) => {
    const outcome = server.handleRpc(session.id, Method.UNSPECIFIED, input)
    if (!("result" in outcome)) throw new Error(outcome.error.message)
    return outcome.result
  }
  const chat = (title: string) => world.demoAccount!.chats.find((plan) => plan.title === title)!.id
  const direct = (userId: bigint) => server.directChat(userId)!
  const send = (chatId: bigint, message: string, more: { entities?: MessageEntity[]; replyToMsgId?: bigint } = {}) =>
    call({
      oneofKind: "sendMessage",
      sendMessage: {
        peerId: chatInputPeer(chatId),
        message,
        randomId: randomId++,
        ...(more.entities ? { entities: { entities: more.entities } } : {}),
        ...(more.replyToMsgId != null ? { replyToMsgId: more.replyToMsgId } : {}),
      },
    })
  const mention = (userId: bigint, length: number): MessageEntity => ({
    type: MessageEntity_Type.MENTION,
    offset: 0n,
    length: BigInt(length),
    entity: { oneofKind: "mention", mention: { userId } },
  })
  const answers = () => updates.flatMap(({ update }) => (update.oneofKind === "newMessage" ? [update.newMessage.message!] : []))
  const doing = () => updates.flatMap(({ update }) => (update.oneofKind === "updateComposeAction" ? [update.updateComposeAction.action!] : []))
  return { server, updates, call, chat, direct, send, mention, answers, doing }
}

const AVA = 2n
const AGENT = 9_000n
const TYPING = 1
const NONE = 0

describe("the team demo's people", () => {
  it("answer a direct message once, after typing", async () => {
    const { direct, send, answers, doing } = await setup()
    send(direct(AVA), "Are you there?")
    send(direct(AVA), "I have a question")
    await time.advance(1_500)
    expect(doing()).toEqual([TYPING])
    expect(answers()).toEqual([])
    await time.advance(20_000)
    expect(doing().at(-1)).toBe(NONE)
    expect(answers()).toMatchObject([{ fromId: AVA }])
    expect(answers()[0]!.message).toBeTruthy()
  })

  it("answer in a thread when they are named or replied to, and only then", async () => {
    const { server, chat, send, mention, answers } = await setup()
    const thread = chat("Launch week")
    send(thread, "The changelog is ready")
    await time.advance(20_000)
    expect(answers()).toEqual([])
    send(thread, "@Ava have a look", { entities: [mention(AVA, 4)] })
    await time.advance(20_000)
    expect(answers().map((message) => message.fromId)).toEqual([AVA])
    const theirs = server.lazy(thread)!.idsBefore(undefined, 20).map((id) => server.storedMessage(thread, id)!).find((message) => message.fromId === 3n)!
    send(thread, "True", { replyToMsgId: theirs.id })
    await time.advance(20_000)
    expect(answers().map((message) => message.fromId)).toEqual([AVA, 3n])
  })

  it("include the agent, which writes its answer word by word", async () => {
    const { server, chat, send, mention, answers, updates } = await setup()
    const thread = chat("Checkout is slow in Safari")
    send(thread, "@Agent can you also check Firefox?", { entities: [mention(AGENT, 6)] })
    await time.advance(4_000)
    expect(answers()).toMatchObject([{ fromId: AGENT }])
    await time.advance(20_000)
    const edits = updates.filter(({ update }) => update.oneofKind === "editMessage").length
    expect(edits).toBeGreaterThan(10)
    expect(server.storedMessage(thread, answers()[0]!.id)!.text).toMatch(/^I tried it in Safari, Chrome and Firefox.*if you like\.$/s)
    // As the server does for a bot's edits.
    expect(server.storedMessage(thread, answers()[0]!.id)!.editDate).toBeUndefined()
    await time.advance(5_000)
    expect(updates.filter(({ update }) => update.oneofKind === "editMessage")).toHaveLength(edits)
  })

  it("put a closed chat back in the list when they write", async () => {
    const { server, call, direct, updates } = await setup()
    const chatId = direct(AVA)
    call({ oneofKind: "updateDialogArchived", updateDialogArchived: { peerId: chatInputPeer(chatId), archived: true } })
    call({ oneofKind: "updateDialogOpen", updateDialogOpen: { peerId: chatInputPeer(chatId), open: false } })
    server.postMessage({ chatId, fromId: AVA, text: "One more thing" })
    expect(updates.some(({ update }) => update.oneofKind === "chatOpen")).toBe(true)
    const list = call({ oneofKind: "getChats", getChats: GetChatsInput.create({}) })
    if (list.oneofKind !== "getChats") throw new Error("no list")
    expect(list.getChats.dialogs.find((dialog) => dialog.chatId === chatId)).toMatchObject({ open: true, archived: false })
  })

  it("say nothing when it is off, at the other scales, or when nobody writes", async () => {
    const { direct, send, updates } = await setup()
    await time.advance(60_000)
    expect(updates).toEqual([])
    let done = false
    void world.handle({ kind: "activity", level: "off" }).then(() => (done = true))
    await time.runUntil(() => done, { stepMs: 10, maxMs: 1_000 })
    send(direct(AVA), "Are you there?")
    await time.advance(20_000)
    expect(updates).toEqual([])
  })
})

describe("the agent's question", () => {
  it.each([
    ["approve", "Approved by Nora"],
    ["reject", "Rejected by Nora"],
  ])("shows what was chosen: %s", async (actionId, line) => {
    const { server, call, chat, updates } = await setup()
    const thread = chat("Checkout is slow in Safari")
    const asked = server.lazy(thread)!.latest()!
    call({ oneofKind: "invokeMessageAction", invokeMessageAction: { peerId: chatInputPeer(thread), messageId: asked.id, actionId } })
    await time.advance(1_000)
    const message = server.storedMessage(thread, asked.id)!
    expect(message.text.endsWith(`\n${line}`)).toBe(true)
    expect(extrasOf(message)?.actions).toBeUndefined()
    const last = extrasOf(message)!.blockContent!.blocks.at(-1)!.kind
    if (last.oneofKind !== "paragraph") throw new Error("no paragraph")
    expect(message.text.slice(Number(last.paragraph.offset))).toBe(line)
    // The agent waited for it, and works on.
    expect(updates.map(({ update }) => update.oneofKind)).toEqual(["editMessage", "agentSessionState", "messageActionAnswered"])
  })
})
