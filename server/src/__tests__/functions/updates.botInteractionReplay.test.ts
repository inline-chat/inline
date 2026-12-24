import { beforeEach, describe, expect, test } from "bun:test"
import {
  AgentSessionControl,
  AgentSessionProvider,
  BlockFormText_Kind,
  SyncSkippedSequence_Reason,
  type BlockText,
  type GetUpdatesResult,
  type InputPeer,
  type Update,
} from "@inline-chat/protocol/core"
import { setupTestLifecycle, testUtils } from "../setup"
import { db } from "@in/server/db"
import { BotUpdatesModel } from "@in/server/db/models/botUpdates"
import { chats, updates, users, type DbUser } from "@in/server/db/schema"
import { UpdateBucket } from "@in/server/db/schema/updates"
import { getUpdates } from "@in/server/functions/updates.getUpdates"
import { invokeMessageAction, resetWidgetCallLimitsForTests } from "@in/server/functions/messages.invokeMessageAction"
import { removeChatParticipant } from "@in/server/functions/messages.removeChatParticipant"
import { sendMessage } from "@in/server/functions/messages.sendMessage"
import { applicationBackgroundWork } from "@in/server/lifecycle/backgroundWork"
import { controlAgentSession } from "@in/server/modules/agentSessions/control"
import { connectAgentSession } from "@in/server/modules/agentSessions/service"
import { authorizeLiveRecipients } from "@in/server/modules/internalMessaging/liveAuthorization"
import { replayCurrentUserUpdate } from "@in/server/modules/internalMessaging/repair"
import { and, asc, eq } from "drizzle-orm"

const bytes = (value: string) => new TextEncoder().encode(value)
const text = (value: Uint8Array | undefined) => new TextDecoder().decode(value)

const widgetMarkdown = [
  "<iframe title=\"Q3 revenue\" id=\"revenue\" height=\"420\">",
  "<button onclick=\"inline.action('pick', {month: 8})\">August</button>",
  "</iframe>",
].join("\n")

/** Presses and work bar controls stored in a bot's own bucket, as a bot catching up reads them. */
describe("bot interactions on catch-up", () => {
  setupTestLifecycle()

  let owner: DbUser
  let bot: DbUser
  let person: DbUser
  let chatId = 0
  let peer: InputPeer

  beforeEach(async () => {
    resetWidgetCallLimitsForTests()
    const created = await Promise.all(["owner", "bot", "person"].map((name) =>
      testUtils.createUser(`interaction-replay-${name}-${crypto.randomUUID()}@example.com`)))
    owner = created[0]!
    bot = created[1]!
    person = created[2]!
    await db.update(users).set({ bot: true, botCreatorId: owner.id }).where(eq(users.id, bot.id))
    const chat = await testUtils.createChat(null, "Work", "thread", false, owner.id)
    chatId = chat!.id
    peer = chatPeer(chatId)
    for (const user of [owner, bot, person]) await testUtils.addParticipant(chatId, user.id)
    await BotUpdatesModel.ensureStream(bot.id)
  })

  const chatPeer = (id: number): InputPeer => ({ type: { oneofKind: "chat", chat: { chatId: BigInt(id) } } })

  const sentId = (result: Awaited<ReturnType<typeof sendMessage>>): bigint => {
    const sent = result.updates.find((update) => update.update.oneofKind === "newMessage")
    if (sent?.update.oneofKind !== "newMessage") throw new Error("message was not sent")
    return sent.update.newMessage.message!.id
  }

  const sendButton = async (to: InputPeer = peer) => sentId(await sendMessage({
    peerId: to,
    message: "Deploy?",
    actions: { rows: [{ actions: [{
      actionId: "approve", text: "Approve", style: 0, requiredGrant: 0,
      action: { oneofKind: "callback", callback: { data: bytes("deploy:prod") } },
    }] }] },
  }, testUtils.functionContext({ userId: bot.id })))

  const sendForm = async () => {
    let message = ""
    const range = (value: string): BlockText => {
      const offset = message.length
      message += `${value}\n`
      return { offset: BigInt(offset), length: BigInt(value.length) }
    }
    const field = (fieldId: string, label: string, kind: BlockFormText_Kind) => ({
      fieldId, label: range(label), required: true, kind: { oneofKind: "text" as const, text: { kind } },
    })
    const botBlockContent = { blocks: [{ kind: { oneofKind: "form" as const, form: {
      formId: "question", title: range("Details?"), requiredGrant: 0, closed: false,
      fields: [field("reason", "Reason", BlockFormText_Kind.SINGLE_LINE), field("key", "Key", BlockFormText_Kind.SECRET)],
    } } }] }
    return sentId(await sendMessage({ peerId: peer, message, botBlockContent }, testUtils.functionContext({ userId: bot.id })))
  }

  const sendWidget = async () => sentId(await sendMessage(
    { peerId: peer, message: widgetMarkdown, parseMarkdown: true },
    { ...testUtils.functionContext({ userId: bot.id }), isBot: true },
  ))

  const asPerson = () => testUtils.functionContext({ userId: person.id })
  const press = async (messageId: bigint, to: InputPeer = peer) =>
    (await invokeMessageAction({ peerId: to, messageId, actionId: "approve" }, asPerson())).interactionId
  const submitForm = async (messageId: bigint) => (await invokeMessageAction({
    peerId: peer, messageId, actionId: "question",
    form: { values: [
      { fieldId: "reason", value: { oneofKind: "text", text: "Quarterly review" }, redacted: false },
      { fieldId: "key", value: { oneofKind: "text", text: "super-secret-key" }, redacted: false },
    ] },
  }, asPerson())).interactionId
  const callWidget = async (messageId: bigint) => (await invokeMessageAction({
    peerId: peer, messageId, actionId: "revenue", widgetCall: { name: "pick", payload: bytes("{\"month\":8}") },
  }, asPerson())).interactionId

  const connectSession = async () => (await connectAgentSession({
    peerId: peer, botUserId: BigInt(bot.id), provider: AgentSessionProvider.CODEX,
    instanceRef: "installation", sessionRef: "session", relation: 0,
  }, owner.id)).agentSession!.id
  // The owner always holds the steer grant.
  const stop = async (agentSessionId: bigint) =>
    (await controlAgentSession({ agentSessionId, op: AgentSessionControl.STOP }, owner.id)).interactionId

  const removeBot = () => removeChatParticipant({ chatId, userId: bot.id }, testUtils.functionContext({ userId: owner.id }))

  const storedSeqs = async (userId: number) => (await db.select({ seq: updates.seq }).from(updates)
    .where(and(eq(updates.bucket, UpdateBucket.User), eq(updates.entityId, userId)))
    .orderBy(asc(updates.seq))).map((row) => row.seq)

  /** Reads the bot's whole user bucket the way a bot catching up does. */
  const replay = async (userId = bot.id): Promise<GetUpdatesResult> => {
    const result = await getUpdates({
      bucket: { type: { oneofKind: "user", user: {} } }, startSeq: 0n, seqEnd: 0n, totalLimit: 0, limit: 100,
    }, testUtils.functionContext({ userId }))
    // Every stored sequence is delivered or skipped, exactly once.
    const accounted = [...result.updates.map((update) => Number(update.seq)), ...result.skippedSequences.map((skip) => Number(skip.seq))]
    expect(accounted.sort((a, b) => a - b)).toEqual(await storedSeqs(userId))
    expect(result.final).toBe(true)
    return result
  }

  const interactions = (result: GetUpdatesResult): Update["update"][] => result.updates.map((update) => update.update)
    .filter((update) => update.oneofKind === "messageActionInvoked" || update.oneofKind === "agentSessionControl")
  const expectSkipped = (result: GetUpdatesResult, interactionIds: bigint[]) => {
    for (const seq of interactionIds) {
      expect(result.skippedSequences).toContainEqual({ seq, reason: SyncSkippedSequence_Reason.IRRELEVANT_TO_BUCKET })
    }
  }

  test("a bot in the chat replays each interaction in full, and live delivery admits it", async () => {
    const [button, form, widget, session] = [await sendButton(), await sendForm(), await sendWidget(), await connectSession()]
    const ids = [await press(button), await submitForm(form), await callWidget(widget), await stop(session)]

    const result = await replay()
    const replayed = interactions(result)
    const [pressed, submitted, called, controlled] = replayed
    if (pressed?.oneofKind !== "messageActionInvoked" || submitted?.oneofKind !== "messageActionInvoked" ||
      called?.oneofKind !== "messageActionInvoked" || controlled?.oneofKind !== "agentSessionControl") {
      throw new Error("expected all four interactions in order")
    }
    expect(pressed.messageActionInvoked).toMatchObject({
      interactionId: ids[0]!, chatId: BigInt(chatId), messageId: button, actorUserId: BigInt(person.id), actionId: "approve",
    })
    expect(text(pressed.messageActionInvoked.data)).toBe("deploy:prod")
    // Ordinary form text is stored and replayed; only secret fields are redacted.
    expect(submitted.messageActionInvoked.form?.values).toEqual([
      { fieldId: "reason", value: { oneofKind: "text", text: "Quarterly review" }, redacted: false },
      { fieldId: "key", value: { oneofKind: undefined }, redacted: true },
    ])
    expect(called.messageActionInvoked.widgetCall?.name).toBe("pick")
    expect(text(called.messageActionInvoked.widgetCall?.payload)).toBe("{\"month\":8}")
    expect(controlled.agentSessionControl).toMatchObject({
      interactionId: ids[3]!, agentSessionId: session, op: AgentSessionControl.STOP, actorUserId: BigInt(owner.id), chatId: BigInt(chatId),
    })

    for (const update of replayed) {
      expect(await authorizeLiveRecipients([{ update }], [bot.id])).toEqual([bot.id])
    }
  })

  test("live delivery and the bot HTTP API follow the bot's place in the chat", async () => {
    const [button, session] = [await sendButton(), await connectSession()]
    await press(button)
    await stop(session)
    const beforeRemoval = interactions(await replay())
    expect(beforeRemoval).toHaveLength(2)
    const httpActions = async () => {
      await applicationBackgroundWork.waitForIdle()
      return (await BotUpdatesModel.getUpdates(bot.id, { timeout: 0 })).filter((update) => "message_action" in update)
    }
    expect(await httpActions()).toHaveLength(1)
    await removeBot()
    await press(button)

    for (const update of beforeRemoval) {
      expect(await authorizeLiveRecipients([{ update }], [bot.id])).toEqual([])
    }
    expect(await httpActions()).toEqual([])
  })

  test("catching up follows the bot's place in the chat", async () => {
    const [button, form, widget] = [await sendButton(), await sendForm(), await sendWidget()]
    const ids = [await press(button), await submitForm(form), await callWidget(widget)]
    await removeBot()

    const result = await replay()
    expect(interactions(result)).toEqual([])
    expectSkipped(result, ids)
  })

  test("a press for a bot that isn't in the chat stores nothing and answers 0", async () => {
    const [button, form, widget] = [await sendButton(), await sendForm(), await sendWidget()]
    await removeBot()
    const before = await storedSeqs(bot.id)

    // Clients take 0 as "nothing will answer".
    expect([await press(button), await submitForm(form), await callWidget(widget)]).toEqual([0n, 0n, 0n])
    expect(await storedSeqs(bot.id)).toEqual(before)
  })

  test("each Stop is replayed in order", async () => {
    const session = await connectSession()
    const sentBefore = await stop(session)
    await removeBot()
    const sentAfter = await stop(session)

    expect(interactions(await replay()).map((update) =>
      update.oneofKind === "agentSessionControl" ? update.agentSessionControl.interactionId : undefined,
    )).toEqual([sentBefore, sentAfter])
  })

  test("the connected-user repair follows the bot's place in the chat", async () => {
    const admitted = await press(await sendButton())
    // No socket is open in this test, so an admitted record stops at the transport.
    expect(await replayCurrentUserUpdate(bot.id, Number(admitted))).toBe("transport_not_accepted")
    await removeBot()
    expect(await replayCurrentUserUpdate(bot.id, Number(admitted))).toBe("filtered_record")
  })

  test("the bot's own removal and lowered permissions still replay", async () => {
    await removeBot()
    const result = await replay()
    expect(result.updates.map((update) => update.update)).toEqual([
      { oneofKind: "userRemovedFromChat", userRemovedFromChat: { chatId: BigInt(chatId) } },
      { oneofKind: "chatPermissions", chatPermissions: { chatId: BigInt(chatId), permissions: { canUpdateInfo: false } } },
    ])
    expect(result.skippedSequences).toEqual([])
  })

  test("a bot keeps replaying presses in its DM and in a reply thread it reaches through the parent", async () => {
    const dm = await testUtils.createPrivateChat(bot, person)
    const [child] = await db.insert(chats).values({
      type: "thread", title: "Replies", publicThread: false, createdBy: owner.id, parentChatId: chatId,
    }).returning()
    const dmPeerForBot: InputPeer = { type: { oneofKind: "user", user: { userId: BigInt(person.id) } } }
    const dmPeerForPerson: InputPeer = { type: { oneofKind: "user", user: { userId: BigInt(bot.id) } } }
    await press(await sendButton(dmPeerForBot), dmPeerForPerson)
    await press(await sendButton(chatPeer(child!.id)), chatPeer(child!.id))

    expect(interactions(await replay()).map((update) =>
      update.oneofKind === "messageActionInvoked" ? Number(update.messageActionInvoked.chatId) : 0,
    )).toEqual([dm!.id, child!.id])
  })
})
