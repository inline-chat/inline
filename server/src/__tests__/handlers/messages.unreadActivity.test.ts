import { describe, expect, spyOn, test } from "bun:test"
import { RpcError_Code, type InputPeer, type ReadActivityInput } from "@inline-chat/protocol/core"
import type { HandlerContext } from "@in/server/realtime/types"
import { getUnreadActivity, readActivity } from "@in/server/realtime/handlers/messages.unreadActivity"
import { ChatModel } from "@in/server/db/models/chats"
import { setupTestLifecycle, defaultTestContext, testUtils } from "../setup"

let sequence = 0
const createUser = (label: string) =>
  testUtils.createUser(`unread-activity-${label}-${Date.now()}-${sequence++}@example.com`)

const contextFor = (userId: number): HandlerContext => ({
  userId,
  sessionId: defaultTestContext.sessionId,
  connectionId: "unread-activity-test",
  sendRaw: () => {},
  sendRpcReply: () => {},
})

const chatPeer = (chatId: number | bigint): InputPeer => ({ type: { oneofKind: "chat", chat: { chatId: BigInt(chatId) } } })
const userPeer = (userId: number | bigint): InputPeer => ({ type: { oneofKind: "user", user: { userId: BigInt(userId) } } })

const readInput = (input: Partial<ReadActivityInput>): ReadActivityInput => ({
  messageIds: [],
  allMentions: false,
  allReactions: false,
  ...input,
})

const rejectsWith = async (promise: Promise<unknown>, code: RpcError_Code) => {
  const error = await promise.then(
    () => undefined,
    (error: unknown) => error,
  )
  expect(error).toMatchObject({ code })
}

async function dmFixture() {
  const alice = await createUser("alice")
  const bob = await createUser("bob")
  const chat = await testUtils.createPrivateChat(alice, bob)
  if (!chat) throw new Error("Failed to create DM")
  return { alice, bob, chat }
}

describe("messages.unreadActivity handlers", () => {
  setupTestLifecycle()

  test("rejects more than 1000 message ids before resolving the chat", async () => {
    const { alice, chat } = await dmFixture()
    const resolve = spyOn(ChatModel, "getAuthorizedChatFromInputPeer")
    try {
      const messageIds = Array.from({ length: 1001 }, (_, index) => BigInt(index + 1))
      await rejectsWith(readActivity(readInput({ peerId: chatPeer(chat.id), messageIds }), contextFor(alice.id)), RpcError_Code.BAD_REQUEST)
      expect(resolve).not.toHaveBeenCalled()

      // The limit is inclusive.
      const atLimit = Array.from({ length: 1000 }, (_, index) => BigInt(index + 1))
      expect(await readActivity(readInput({ peerId: chatPeer(chat.id), messageIds: atLimit }), contextFor(alice.id))).toEqual({})
    } finally {
      resolve.mockRestore()
    }
  })

  test("rejects negative and out-of-range message ids", async () => {
    const { alice, chat } = await dmFixture()
    const context = contextFor(alice.id)
    const peerId = chatPeer(chat.id)
    // Message ids are Postgres integers: past int32 used to reach the query and fail as an internal error.
    const maxId = 2_147_483_647n
    for (const bad of [-1n, maxId + 1n, BigInt(Number.MAX_SAFE_INTEGER) + 1n]) {
      await rejectsWith(readActivity(readInput({ peerId, messageIds: [1n, bad] }), context), RpcError_Code.BAD_REQUEST)
      await rejectsWith(readActivity(readInput({ peerId, allMentions: true, maxId: bad }), context), RpcError_Code.BAD_REQUEST)
      await rejectsWith(getUnreadActivity({ peerId, reactions: false, offsetId: bad }, context), RpcError_Code.BAD_REQUEST)
    }

    expect(await readActivity(readInput({ peerId, messageIds: [0n, maxId], maxId }), context)).toEqual({})
    expect(await readActivity(readInput({ peerId, allReactions: true, maxId }), context)).toEqual({})
    expect(await getUnreadActivity({ peerId, reactions: true, offsetId: maxId }, context)).toMatchObject({ messageIds: [] })
  })

  test("rejects a missing peer", async () => {
    const { alice } = await dmFixture()
    await rejectsWith(readActivity(readInput({ messageIds: [1n] }), contextFor(alice.id)), RpcError_Code.PEER_ID_INVALID)
    await rejectsWith(getUnreadActivity({ reactions: false }, contextFor(alice.id)), RpcError_Code.PEER_ID_INVALID)
  })

  test("maps a chat that does not exist to the peer kind's invalid id", async () => {
    const { alice } = await dmFixture()
    const stranger = await createUser("no-dm")
    const context = contextFor(alice.id)

    await rejectsWith(readActivity(readInput({ peerId: chatPeer(999_999_999) }), context), RpcError_Code.CHAT_ID_INVALID)
    await rejectsWith(getUnreadActivity({ peerId: chatPeer(999_999_999), reactions: false }, context), RpcError_Code.CHAT_ID_INVALID)
    // A user peer with no DM yet names a peer, not a chat.
    await rejectsWith(readActivity(readInput({ peerId: userPeer(stranger.id) }), context), RpcError_Code.PEER_ID_INVALID)
    await rejectsWith(getUnreadActivity({ peerId: userPeer(stranger.id), reactions: false }, context), RpcError_Code.PEER_ID_INVALID)
  })

  test("rejects a chat the caller cannot access", async () => {
    const { chat: otherDm } = await dmFixture()
    const outsider = await createUser("outsider")
    const context = contextFor(outsider.id)

    await rejectsWith(readActivity(readInput({ peerId: chatPeer(otherDm.id), allMentions: true }), context), RpcError_Code.PEER_ID_INVALID)
    await rejectsWith(getUnreadActivity({ peerId: chatPeer(otherDm.id), reactions: false }, context), RpcError_Code.PEER_ID_INVALID)

    const { space, users } = await testUtils.createSpaceWithMembers("Unread activity", [
      `unread-activity-participant-${Date.now()}@example.com`,
      `unread-activity-member-${Date.now()}@example.com`,
    ])
    const [participant, member] = users
    const privateThread = await testUtils.createChat(space.id, "Private", "thread", false)
    if (!participant || !member || !privateThread) throw new Error("Failed to create fixtures")
    await testUtils.addParticipant(privateThread.id, participant.id)

    await rejectsWith(
      getUnreadActivity({ peerId: chatPeer(privateThread.id), reactions: false }, contextFor(member.id)),
      RpcError_Code.PEER_ID_INVALID,
    )
    await rejectsWith(
      readActivity(readInput({ peerId: chatPeer(privateThread.id), allReactions: true }), contextFor(member.id)),
      RpcError_Code.PEER_ID_INVALID,
    )
    expect(await getUnreadActivity({ peerId: chatPeer(privateThread.id), reactions: false }, contextFor(participant.id)))
      .toMatchObject({ messageIds: [], unreadMentionsCount: 0, unreadReactionsCount: 0 })
  })
})
