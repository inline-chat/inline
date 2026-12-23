import { describe, expect, spyOn, test } from "bun:test"
import {
  AgentRunState,
  AgentSessionProvider,
  AgentSessionState,
  type GetUpdatesResult,
  type InputPeer,
  type Update,
  type UpdateAgentSessionState,
} from "@inline-chat/protocol/core"
import { setupTestLifecycle, testUtils } from "../setup"
import { db } from "@in/server/db"
import { chats, members, users } from "@in/server/db/schema"
import { getUpdates } from "@in/server/functions/updates.getUpdates"
import { connectAgentSession } from "@in/server/modules/agentSessions/service"
import { moveAgentSession } from "@in/server/modules/agentSessions/move"
import { updateAgentSessionState } from "@in/server/modules/agentSessions/state"
import { AccessGuards } from "@in/server/modules/authorization/accessGuards"
import { RealtimeUpdates } from "@in/server/realtime/message"
import { RealtimeRpcError } from "@in/server/realtime/errors"
import { eq } from "drizzle-orm"

// A moved work writes one durable update into the chat it left and one into the
// chat it went to. Replaying either bucket must give the update that was pushed
// live with the same sequence.
setupTestLifecycle()

const peer = (id: number): InputPeer => ({ type: { oneofKind: "chat", chat: { chatId: BigInt(id) } } })

async function createThread(ownerId: number, participantIds: number[], parentChatId?: number, spaceId?: number) {
  const chat = await testUtils.createChat(spaceId ?? null, `thread ${crypto.randomUUID()}`, "thread", false, ownerId)
  if (!chat) throw new Error("chat missing")
  if (parentChatId !== undefined) await db.update(chats).set({ parentChatId }).where(eq(chats.id, chat.id))
  for (const id of participantIds) await testUtils.addParticipant(chat.id, id)
  return chat
}

async function fixture() {
  const create = (name: string) => testUtils.createUser(`move-parent-${name}-${crypto.randomUUID()}@example.test`)
  const owner = await create("owner")
  const bot = await create("bot")
  const reader = await create("reader")
  await db.update(users).set({ bot: true, botCreatorId: owner.id }).where(eq(users.id, bot.id))
  const thread = await createThread(owner.id, [owner.id, bot.id, reader.id])
  const connected = await connectAgentSession({
    peerId: peer(thread.id), botUserId: BigInt(bot.id), provider: AgentSessionProvider.CODEX,
    instanceRef: "move-parent-installation", sessionRef: crypto.randomUUID(), relation: 0,
  }, owner.id)
  if (!connected.agentSession) throw new Error("session missing")
  return { owner, bot, reader, thread, sessionId: connected.agentSession.id }
}

/** Runs `action` and returns the agent session updates pushed live to `userId`. */
async function livePushes(userId: number, action: () => Promise<unknown>): Promise<Update[]> {
  const push = spyOn(RealtimeUpdates, "pushToUser")
  try {
    await action()
    return push.mock.calls
      .filter(([id]) => id === userId)
      .flatMap(([, updates]) => updates)
      .filter((update) => update.update.oneofKind === "agentSessionState")
  } finally {
    push.mockRestore()
  }
}

const replay = (chatId: number, userId: number): Promise<GetUpdatesResult> => getUpdates({
  bucket: { type: { oneofKind: "chat", chat: { peerId: peer(chatId) } } },
  startSeq: 0n, seqEnd: 0n, totalLimit: 0, limit: 0,
}, testUtils.functionContext({ userId }))

function payload(update: Update | undefined): UpdateAgentSessionState {
  if (update?.update.oneofKind !== "agentSessionState") throw new Error("not an agent session update")
  return update.update.agentSessionState
}

function chatIdOf(value: UpdateAgentSessionState["bucketPeerId"]): number | undefined {
  return value?.type.oneofKind === "chat" ? Number(value.type.chat.chatId) : undefined
}

/** The live and the replayed update of one bucket, matched by sequence. */
async function liveAndReplayed(live: Update[], bucketChatId: number, userId: number) {
  const pushed = live.find((update) => chatIdOf(payload(update).bucketPeerId) === bucketChatId)
  if (!pushed) throw new Error("no live update for the bucket")
  const result = await replay(bucketChatId, userId)
  const replayed = result.updates.find((update) => update.seq === pushed.seq)
  if (!replayed) throw new Error("sequence not replayed")
  return { live: payload(pushed), replayed: payload(replayed), result }
}

describe("replay of a moved agent session", () => {
  test("the new chat's bucket replays exactly the live update", async () => {
    const f = await fixture()
    const child = await createThread(f.owner.id, [], f.thread.id)
    const live = await livePushes(f.reader.id, () =>
      moveAgentSession({ agentSessionId: f.sessionId, destinationPeerId: peer(child.id) }, f.bot.id))
    expect(live).toHaveLength(2)

    const target = await liveAndReplayed(live, child.id, f.reader.id)
    expect(target.live.agentSession?.parentChatId).toBe(BigInt(f.thread.id))
    expect(target.replayed).toEqual(target.live)
  })

  test("a state change without a move replays exactly the live update in a subthread", async () => {
    const f = await fixture()
    const child = await createThread(f.owner.id, [], f.thread.id)
    await moveAgentSession({ agentSessionId: f.sessionId, destinationPeerId: peer(child.id) }, f.bot.id)
    const live = await livePushes(f.reader.id, () => updateAgentSessionState({
      agentSessionId: f.sessionId,
      state: AgentSessionState.create({ runState: AgentRunState.WORKING, revision: 100n }),
    }, f.bot.id))
    expect(live).toHaveLength(1)

    const state = await liveAndReplayed(live, child.id, f.reader.id)
    expect(state.live.agentSession?.parentChatId).toBe(BigInt(f.thread.id))
    expect(state.replayed).toEqual(state.live)
  })

  test("top-level thread to subthread: the old bucket replays the new chat's parent", async () => {
    const f = await fixture()
    const child = await createThread(f.owner.id, [], f.thread.id)
    const live = await livePushes(f.reader.id, () =>
      moveAgentSession({ agentSessionId: f.sessionId, destinationPeerId: peer(child.id) }, f.bot.id))

    const source = await liveAndReplayed(live, f.thread.id, f.reader.id)
    expect(chatIdOf(source.live.agentSession?.peerId)).toBe(child.id)
    expect(source.live.agentSession?.parentChatId).toBe(BigInt(f.thread.id))
    // Everything but the parent already agrees.
    const withoutParent = (value: UpdateAgentSessionState) =>
      ({ ...value, agentSession: { ...value.agentSession, parentChatId: undefined } })
    expect(withoutParent(source.replayed)).toEqual(withoutParent(source.live))
    expect(source.replayed.agentSession?.parentChatId).toBe(source.live.agentSession?.parentChatId)
  })

  test("subthread to nested subthread: the old bucket replays the new chat's parent, not its own", async () => {
    const f = await fixture()
    const child = await createThread(f.owner.id, [], f.thread.id)
    const nested = await createThread(f.owner.id, [], child.id)
    await moveAgentSession({ agentSessionId: f.sessionId, destinationPeerId: peer(child.id) }, f.bot.id)
    const live = await livePushes(f.reader.id, () =>
      moveAgentSession({ agentSessionId: f.sessionId, destinationPeerId: peer(nested.id) }, f.bot.id))

    const source = await liveAndReplayed(live, child.id, f.reader.id)
    expect(chatIdOf(source.replayed.agentSession?.peerId)).toBe(nested.id)
    expect(source.live.agentSession?.parentChatId).toBe(BigInt(child.id))
    // The parent must be the chat it left, not the top-level thread above that.
    expect(source.replayed.agentSession?.parentChatId).toBe(BigInt(child.id))
  })

  test("a work cannot move from a subthread back up to its parent", async () => {
    const f = await fixture()
    const child = await createThread(f.owner.id, [], f.thread.id)
    await moveAgentSession({ agentSessionId: f.sessionId, destinationPeerId: peer(child.id) }, f.bot.id)
    const error = await moveAgentSession(
      { agentSessionId: f.sessionId, destinationPeerId: peer(f.thread.id) }, f.bot.id,
    ).then(() => undefined, (reason: unknown) => reason)
    expect(error).toBeInstanceOf(RealtimeRpcError)
    if (!(error instanceof RealtimeRpcError)) return
    expect(error.code).toBe(RealtimeRpcError.Code.BAD_REQUEST)
  })

  test("a move into a chat kept in a space replays the live update, with only the old chat's data", async () => {
    const f = await fixture()
    const space = await testUtils.createSpace("Move parent space")
    if (!space) throw new Error("space missing")
    for (const user of [f.owner, f.bot]) await db.insert(members).values({ spaceId: space.id, userId: user.id, role: "member" })
    // The child is in a space and its parent is not.
    const child = await createThread(f.owner.id, [f.owner.id, f.bot.id], f.thread.id, space.id)
    const [stored] = await db.select().from(chats).where(eq(chats.id, child.id))
    if (!stored) throw new Error("child missing")
    expect(await AccessGuards.hasChatAccess(stored, f.reader.id)).toBe(false)

    const live = await livePushes(f.reader.id, () =>
      moveAgentSession({ agentSessionId: f.sessionId, destinationPeerId: peer(child.id) }, f.bot.id))
    // One update, in the old chat's bucket.
    expect(live).toHaveLength(1)
    const source = await liveAndReplayed(live, f.thread.id, f.reader.id)
    expect(chatIdOf(source.live.agentSession?.peerId)).toBe(child.id)
    expect(chatIdOf(source.replayed.agentSession?.peerId)).toBe(child.id)
    expect((source.result.sidecars?.chats ?? []).map((chat) => Number(chat.id))).toEqual([f.thread.id])
    const refused = await replay(child.id, f.reader.id).then(() => false, () => true)
    expect(refused).toBe(true)
  })
})
