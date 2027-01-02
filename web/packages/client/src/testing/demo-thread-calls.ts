import { GetChatHistoryMode, GetChatTranscriptResult_StopReason, MessageEntity_Type, Method, RpcError_Code, type InputPeer, type Message, type RpcCall, type Update } from "@inline-chat/protocol/core"
import type { DemoChatPlan } from "./demo-account"
import { badRequest, fail, unsequenced } from "./demo-answers"
import { extrasOf, type DemoExtras } from "./demo-content"
import { demoUserName } from "./demo-people"
import type { DemoServerModel } from "./demo-server-model"
import { demoTranslation } from "./demo-translations"
import { chatPeer, type ModelChat, type ModelMessage, type RpcOutcome } from "./server-model"

/**
 * What is done to a thread as a whole: who is in it, deleting, clearing,
 * moving, opening it to its space, translating, and the mentions and reactions
 * in it the account has not seen. The rules are those of
 * `server/src/functions/messages.*.ts`.
 */

export type DemoUnreadActivity = { mentions: string[]; reactions: string[] }

type Unread = { mentions: Set<bigint>; reactions: Set<bigint> }

const DAY = 24 * 60 * 60
const MAX_TRANSLATED = 100
const TRANSCRIPT_LIMIT = 500

const ascending = (left: bigint, right: bigint) => (left < right ? -1 : left > right ? 1 : 0)
const noPeer = () => fail(RpcError_Code.PEER_ID_INVALID, "Peer ID is invalid")
const noChat = () => fail(RpcError_Code.CHAT_ID_INVALID, "Chat ID is invalid")
const noUser = () => fail(RpcError_Code.USER_ID_INVALID, "User ID is invalid")
const notAllowed = () => fail(RpcError_Code.UNAUTHENTICATED, "Not allowed")
const adminRequired = () => fail(RpcError_Code.SPACE_ADMIN_REQUIRED, "Space admin is required for this action")

export class DemoThreadCalls {
  private readonly unread = new Map<bigint, Unread>()

  constructor(private readonly model: DemoServerModel) {}

  answer(sessionId: number, input: RpcCall["input"]): RpcOutcome | undefined {
    const { model } = this
    switch (input.oneofKind) {
      case "getChatParticipants": {
        const chat = model.chatFor(input.getChatParticipants.chatId)
        if (!chat) return noChat()
        const participants = model.participantsOf(chat.id)
        const groups = model.spaceCalls.groupsIn(chat.id)
        const userIds = new Set([...participants.map((entry) => entry.userId), ...groups.flatMap(({ group }) => group.userIds)])
        return {
          result: {
            oneofKind: "getChatParticipants",
            getChatParticipants: {
              participants: participants.map((entry) => ({ userId: entry.userId, date: BigInt(entry.date) })),
              users: Array.from(userIds).flatMap((userId) => model.encodeDemoUser(userId) ?? []),
              groupParticipants: groups.map(({ group, date }) => ({ groupId: group.id, date: BigInt(date) })),
              groups: groups.map(({ group }) => model.spaceCalls.encodeGroup(group)),
            },
          },
        }
      }
      case "addChatParticipant":
        return this.addParticipant(sessionId, input.addChatParticipant)
      case "removeChatParticipant":
        return this.removeParticipant(sessionId, input.removeChatParticipant)
      case "deleteChat": {
        const chat = model.chatOf(input.deleteChat.peerId)
        if (!chat) return noPeer()
        const refused = this.refuseDelete(chat)
        if (refused) return refused
        this.delete(chat.id)
        return { result: { oneofKind: "deleteChat", deleteChat: {} } }
      }
      case "clearChatHistory":
        return this.clear(sessionId, input.clearChatHistory)
      case "setChatAutoDelete":
        return this.setAutoDelete(sessionId, input.setChatAutoDelete)
      case "moveThread":
        return this.move(sessionId, input.moveThread.chatId, input.moveThread.spaceId)
      case "updateChatVisibility":
        return this.setVisibility(sessionId, input.updateChatVisibility)
      case "translateMessages": {
        const { peerId, language, messageIds } = input.translateMessages
        const chat = model.chatOf(peerId)
        if (!chat) return noPeer()
        const ids = Array.from(new Set(messageIds)).filter((id) => id > 0n).sort(ascending).slice(-MAX_TRANSLATED)
        if (ids.length === 0 || !language) return badRequest("messages")
        const translations = ids.flatMap((messageId) => {
          const message = model.storedMessage(chat.id, messageId)
          if (!message?.text) return []
          return [{ messageId, language, translation: demoTranslation(message.text, language), date: message.date, msgRev: message.rev ?? 0n }]
        })
        return { result: { oneofKind: "translateMessages", translateMessages: { translations } } }
      }
      case "getChatTranscript":
        return this.transcript(sessionId, input.getChatTranscript.peerId)
      case "updateDialogTranslation": {
        const { peerId, enabled } = input.updateDialogTranslation
        const chat = model.chatOf(peerId)
        if (!chat) return noPeer()
        const updates = model.updateDialog(chat.id, { translation: enabled ?? false }, sessionId)
        return { result: { oneofKind: "updateDialogTranslation", updateDialogTranslation: { updates } } }
      }
      case "getUnreadActivity": {
        const { peerId, reactions, offsetId, limit } = input.getUnreadActivity
        const chat = model.chatOf(peerId)
        if (!chat) return noPeer()
        const unread = this.unreadOf(chat.id)
        const ids = Array.from(reactions ? unread.reactions : unread.mentions)
          .filter((id) => offsetId == null || id > offsetId)
          .sort(ascending)
        const page = ids.slice(0, Math.min(500, Math.max(1, limit ?? 100)))
        return {
          result: {
            oneofKind: "getUnreadActivity",
            getUnreadActivity: { messageIds: page, ...this.counts(chat.id), final: page.length === ids.length },
          },
        }
      }
      case "readActivity": {
        const { peerId, messageIds, allMentions, allReactions, maxId } = input.readActivity
        const chat = model.chatOf(peerId)
        if (!chat) return noPeer()
        if (messageIds.length > 1_000) return badRequest("too many messages")
        this.read(chat.id, { messageIds, allMentions, allReactions, ...(maxId != null ? { maxId } : {}) })
        return { result: { oneofKind: "readActivity", readActivity: {} } }
      }
      default:
        return undefined
    }
  }

  // ---- Participants -------------------------------------------------------------------

  private addParticipant(sessionId: number, input: Extract<RpcCall["input"], { oneofKind: "addChatParticipant" }>["addChatParticipant"]): RpcOutcome {
    const { model } = this
    const { chatId, userId, groupId } = input
    const plan = model.reachablePlan(chatId)
    if (!plan) return noChat()
    if ((userId == null) === (groupId == null) || plan.peerUserId != null || plan.isPublic) return badRequest("not a private thread")
    if (groupId != null) {
      const group = model.spaceCalls.group(groupId)
      if (!group || group.spaceId !== plan.spaceId) return noPeer()
      const known = group.threads.get(chatId)
      const date = known ?? model.now()
      const groupParticipant = { groupId, date: BigInt(date) }
      if (known == null) {
        model.spaceCalls.setGroupInThread(group, chatId, date)
        model.tellChat(chatId, { oneofKind: "participantGroupAdd", participantGroupAdd: { chatId, groupParticipant } }, sessionId)
      }
      const users = group.userIds.flatMap((id) => model.encodeDemoUser(id) ?? [])
      return { result: { oneofKind: "addChatParticipant", addChatParticipant: { groupParticipant, group: model.spaceCalls.encodeGroup(group), users } } }
    }
    const user = model.encodeDemoUser(userId!)
    // Whoever is in a thread of a space is in the space.
    if (!user || (plan.spaceId != null && !model.spaceCalls.roster(plan.spaceId).has(userId!))) return noUser()
    const { participant } = model.addParticipant(chatId, userId!, sessionId)
    return { result: { oneofKind: "addChatParticipant", addChatParticipant: { participant, users: [user] } } }
  }

  private removeParticipant(sessionId: number, input: Extract<RpcCall["input"], { oneofKind: "removeChatParticipant" }>["removeChatParticipant"]): RpcOutcome {
    const { model } = this
    const { chatId, userId, groupId } = input
    const plan = model.reachablePlan(chatId)
    if (!plan) return noChat()
    if ((userId == null) === (groupId == null) || plan.peerUserId != null || plan.isPublic) return badRequest("not a private thread")
    // Everybody may leave; taking somebody out is for whoever made the thread and the space's admins.
    if (userId !== model.selfUserId && !this.manages(plan)) return plan.spaceId != null ? adminRequired() : noPeer()
    if (groupId != null) {
      const group = model.spaceCalls.group(groupId)
      if (!group?.threads.has(chatId)) return noPeer()
      model.spaceCalls.setGroupInThread(group, chatId, undefined)
      model.tellChat(chatId, { oneofKind: "participantGroupDelete", participantGroupDelete: { chatId, groupId } }, sessionId)
    } else {
      model.removeParticipant(chatId, userId!, sessionId)
    }
    return { result: { oneofKind: "removeChatParticipant", removeChatParticipant: {} } }
  }

  /** The account made the thread, or runs its space. */
  private manages(plan: DemoChatPlan) {
    return plan.createdBy === this.model.selfUserId || this.model.spaceCalls.manages(plan.spaceId)
  }

  // ---- Deleting and clearing ------------------------------------------------------------

  private refuseDelete(chat: ModelChat): RpcOutcome | undefined {
    const plan = this.model.reachablePlan(chat.id)!
    if (plan.peerUserId != null) return badRequest("Chat is not a thread")
    const empty = !this.model.titleOf(chat).trim() && this.model.latest(chat) == null
    if (!this.manages(plan) && !empty) return notAllowed()
    if (empty && this.model.repliesTo(chat.id).length > 0) {
      return fail(RpcError_Code.UNAUTHENTICATED, "Delete child threads before deleting this thread")
    }
    return undefined
  }

  /** The thread and every thread below it go for everybody, on every device of the account, deepest first. */
  private delete(chatId: bigint) {
    const { model } = this
    const plan = model.reachablePlan(chatId)!
    const parent = plan.parent
    for (const { id } of this.under(plan).reverse()) {
      const gone = model.recordInChat(id, { oneofKind: "deleteChat", deleteChat: { peerId: chatPeer(id) } })
      model.push([gone, model.record({ oneofKind: "userRemovedFromChat", userRemovedFromChat: { chatId: id } })], "durable")
      model.dropChat(id)
      this.unread.delete(id)
    }
    if (parent) model.tellMessage(parent.chatId, parent.messageId)
  }

  /** The latest messages as Markdown, in the server's shape (`renderHumanReadableChatTranscript`), without media links. */
  private transcript(sessionId: number, peerId: InputPeer | undefined): RpcOutcome {
    const { model } = this
    const chat = model.chatOf(peerId)
    if (!chat) return noPeer()
    const plan = model.reachablePlan(chat.id)
    if (plan?.peerUserId != null) return badRequest("thread")
    const newestFirst: Message[] = []
    while (newestFirst.length <= TRANSCRIPT_LIMIT) {
      const beforeId = newestFirst.at(-1)?.id
      const page = model.handleRpc(sessionId, Method.GET_CHAT_HISTORY, {
        oneofKind: "getChatHistory",
        getChatHistory: {
          peerId,
          limit: 200,
          ...(beforeId === undefined
            ? { mode: GetChatHistoryMode.HISTORY_MODE_LATEST }
            : { mode: GetChatHistoryMode.HISTORY_MODE_OLDER, beforeId }),
        },
      })
      if (!("result" in page) || page.result.oneofKind !== "getChatHistory") return page
      if (page.result.getChatHistory.messages.length === 0) break
      newestFirst.push(...page.result.getChatHistory.messages)
    }
    const latest = newestFirst.slice(0, TRANSCRIPT_LIMIT).reverse()
    const hasMore = newestFirst.length > TRANSCRIPT_LIMIT
    const lines = latest.map((message) => {
      const from = model.encodeDemoUser(message.fromId)
      return `**${from ? demoUserName({ firstName: from.firstName ?? "", ...(from.lastName ? { lastName: from.lastName } : {}) }) : "Unknown"}**\n\n${message.message?.trim() || "_Media_"}`
    })
    const title = model.encodeDemoChat(chat).title
    return {
      result: {
        oneofKind: "getChatTranscript",
        getChatTranscript: {
          markdown: `# ${title}\n\n[Open in Inline](<https://inline.chat/c/${chat.id}>)\n\n## Conversation\n\n${lines.join("\n\n") || "_No messages._"}`,
          messageCount: latest.length,
          hasMore,
          stopReason: hasMore ? GetChatTranscriptResult_StopReason.MESSAGE_LIMIT : GetChatTranscriptResult_StopReason.COMPLETE,
        },
      },
    }
  }

  private clear(sessionId: number, input: Extract<RpcCall["input"], { oneofKind: "clearChatHistory" }>["clearChatHistory"]): RpcOutcome {
    const { model } = this
    const { target, keepLastDays, deleteReplyThreads } = input
    if (keepLastDays < 0 || keepLastDays > 36_500) return badRequest("days")
    let chatIds: bigint[]
    if (target.oneofKind === "spaceId") {
      if (!model.spaceCalls.manages(target.spaceId)) return adminRequired()
      chatIds = model.plansOfSpace(target.spaceId).map((plan) => plan.id)
    } else {
      const chat = target.oneofKind === "peerId" ? model.chatOf(target.peerId) : undefined
      if (!chat) return noPeer()
      const plan = model.reachablePlan(chat.id)!
      if (plan.peerUserId == null && !this.manages(plan)) return plan.spaceId != null ? adminRequired() : notAllowed()
      chatIds = [chat.id]
    }
    const before = keepLastDays > 0 ? BigInt(model.now() - keepLastDays * DAY) : undefined
    const deletedChatIds: bigint[] = []
    const orphanedChatIds: bigint[] = []
    for (const chatId of chatIds) {
      if (deletedChatIds.includes(chatId)) continue
      const cleared = model.clearMessages(chatId, before)
      for (const reply of model.repliesTo(chatId)) {
        if (!cleared.has(reply.parent!.messageId)) continue
        if (deleteReplyThreads) {
          // The threads that answer messages of this one go too, whatever they hold.
          for (const nested of this.under(reply)) {
            model.dropChat(nested.id)
            this.unread.delete(nested.id)
            deletedChatIds.push(nested.id)
          }
        } else {
          model.replace(reply.id, { orphan: true })
          orphanedChatIds.push(reply.id)
        }
      }
      const unread = this.unreadOf(chatId)
      for (const ids of [unread.mentions, unread.reactions]) for (const id of ids) if (cleared.has(id)) ids.delete(id)
    }
    const update: Update["update"] = {
      oneofKind: "clearChatHistory",
      clearChatHistory: {
        target: target.oneofKind === "spaceId" ? target : { oneofKind: "peerId", peerId: chatPeer(chatIds[0]!) },
        ...(before != null ? { beforeDate: before } : {}),
        deleteReplyThreads,
        deletedChatIds,
        orphanedChatIds,
        detachedChatIds: [],
      },
    }
    const live = target.oneofKind === "spaceId" ? model.recordInSpace(target.spaceId, update) : model.recordInChat(chatIds[0]!, update)
    model.push([live], "durable", sessionId)
    for (const chatId of chatIds) model.changed(chatId, true)
    return { result: { oneofKind: "clearChatHistory", clearChatHistory: { updates: [live] } } }
  }

  /** Turned on or shortened, what is older than the period goes at once. */
  private setAutoDelete(sessionId: number, { peerId, period }: Extract<RpcCall["input"], { oneofKind: "setChatAutoDelete" }>["setChatAutoDelete"]): RpcOutcome {
    const { model } = this
    if (period < 0 || period % DAY !== 0 || period > 365 * DAY) return badRequest("period")
    const chat = model.chatOf(peerId)
    if (!chat) return noPeer()
    const plan = model.reachablePlan(chat.id)!
    if (plan.peerUserId == null && !this.manages(plan)) return plan.spaceId != null ? adminRequired() : notAllowed()
    const updates = [model.setInfo(chat.id, { autoDeletePeriod: period }, sessionId)]
    if (period > 0) {
      const cleared = this.clear(sessionId, { target: { oneofKind: "peerId", peerId: peerId! }, keepLastDays: period / DAY, deleteReplyThreads: false })
      if ("result" in cleared && cleared.result?.oneofKind === "clearChatHistory") updates.push(...cleared.result.clearChatHistory.updates)
    }
    return { result: { oneofKind: "setChatAutoDelete", setChatAutoDelete: { updates } } }
  }

  /** A thread and every thread that answers a message in it, however deep. */
  private under(plan: DemoChatPlan): DemoChatPlan[] {
    return [plan, ...this.model.repliesTo(plan.id).flatMap((reply) => this.under(reply))]
  }

  // ---- Where it is and who sees it ---------------------------------------------------------

  private move(sessionId: number, chatId: bigint, spaceId: bigint | undefined): RpcOutcome {
    const { model } = this
    const plan = model.reachablePlan(chatId)
    if (!plan) return noChat()
    if (plan.peerUserId != null || plan.isPublic || plan.parent) return badRequest("Only private threads can be moved")
    const oldSpaceId = plan.spaceId
    const chat = model.chatFor(chatId)!
    if (oldSpaceId === spaceId) return { result: { oneofKind: "moveThread", moveThread: { chat: model.encodeDemoChat(chat) } } }
    if (oldSpaceId != null && spaceId != null) return badRequest("Cross-space thread moves are not supported yet")
    if (spaceId != null) {
      const roster = model.spaceCalls.roster(spaceId)
      if (!roster.has(model.selfUserId)) return fail(RpcError_Code.SPACE_ID_INVALID, "Space ID is invalid")
      if (plan.createdBy !== model.selfUserId && !model.spaceCalls.manages(spaceId)) return adminRequired()
      if (!model.participantsOf(chatId).every((entry) => roster.has(entry.userId))) return badRequest("All participants must be space members")
      if (model.hasTitle(spaceId, model.titleOf(chat))) return badRequest("A thread with that name already exists")
    } else if (!this.manages(plan)) {
      return adminRequired()
    }
    // What answers its messages goes along.
    for (const { id } of this.under(plan)) model.replace(id, { spaceId })
    const update = (): Update["update"] => ({
      oneofKind: "chatMoved",
      chatMoved: {
        chat: model.encodeDemoChat(chat),
        ...(oldSpaceId != null ? { oldSpaceId } : {}),
        ...(spaceId != null ? { newSpaceId: spaceId } : {}),
      },
    })
    model.push(unsequenced([model.recordInChat(chatId, update)]), "durable", sessionId)
    model.changed(chatId, true)
    return { result: { oneofKind: "moveThread", moveThread: { chat: model.encodeDemoChat(chat) } } }
  }

  private setVisibility(sessionId: number, input: Extract<RpcCall["input"], { oneofKind: "updateChatVisibility" }>["updateChatVisibility"]): RpcOutcome {
    const { model } = this
    const { chatId, isPublic } = input
    const plan = model.reachablePlan(chatId)
    if (!plan) return noChat()
    if (plan.spaceId == null || plan.peerUserId != null) return badRequest("Chat is not a space thread")
    if (!this.manages(plan)) return adminRequired()
    const named = input.participants.flatMap((entry) => entry.userId ?? [])
    if (isPublic && named.length > 0) return badRequest("Participants should be empty for public threads")
    if (!isPublic && named.length === 0) return badRequest("Participants are required for private threads")
    const participants = Array.from(new Set([model.selfUserId, ...named]))
    const roster = model.spaceCalls.roster(plan.spaceId)
    if (!participants.every((userId) => roster.has(userId))) return badRequest("All participants must be space members")
    for (const { group } of model.spaceCalls.groupsIn(chatId)) model.spaceCalls.setGroupInThread(group, chatId, undefined)
    model.replace(chatId, { isPublic, participants })
    model.tellChat(chatId, { oneofKind: "chatVisibility", chatVisibility: { chatId, isPublic } }, sessionId)
    return { result: { oneofKind: "updateChatVisibility", updateChatVisibility: { chat: model.encodeDemoChat(model.chatFor(chatId)!) } } }
  }

  // ---- Mentions and reactions not seen -------------------------------------------------------

  counts(chatId: bigint) {
    const unread = this.unreadOf(chatId)
    return { unreadMentionsCount: unread.mentions.size, unreadReactionsCount: unread.reactions.size }
  }

  /** A message came: one that names the account, or answers it, is kept until it is seen. Answers whether it is one. */
  noteMessage(message: ModelMessage, extras: DemoExtras | undefined): boolean {
    // First, so that the seeded ones are counted without this one.
    const unread = this.unreadOf(message.chatId)
    const forAccount = this.isForAccount(message, extras)
    if (forAccount && !unread.mentions.has(message.id)) {
      unread.mentions.add(message.id)
      this.tell(message.chatId, { unreadMentionIds: [message.id] })
    }
    return forAccount
  }

  noteReactions(chatId: bigint, messageId: bigint) {
    const { model } = this
    const message = model.storedMessage(chatId, messageId)
    if (message?.fromId !== model.selfUserId) return
    const unread = this.unreadOf(chatId)
    const reacted = message.reactions.some((reaction) => reaction.userId !== model.selfUserId)
    if (reacted === unread.reactions.has(messageId)) return
    if (reacted) unread.reactions.add(messageId)
    else unread.reactions.delete(messageId)
    this.tell(chatId, reacted ? { unreadReactionIds: [messageId] } : { clearedMessageIds: [messageId] })
  }

  forget(chatId: bigint, messageIds: readonly bigint[]) {
    const unread = this.unreadOf(chatId)
    const known = messageIds.filter((id) => unread.mentions.delete(id) || unread.reactions.delete(id))
    if (known.length > 0) this.tell(chatId, { clearedMessageIds: known })
  }

  /** Told to every device, the one that asks included: its own answer says nothing. */
  read(chatId: bigint, what: { messageIds?: readonly bigint[]; allMentions?: boolean; allReactions?: boolean; maxId?: bigint }) {
    const unread = this.unreadOf(chatId)
    const upTo = (ids: Set<bigint>) => Array.from(ids).filter((id) => what.maxId == null || id <= what.maxId)
    const cleared = new Set([
      ...(what.messageIds ?? []),
      ...(what.allMentions ? upTo(unread.mentions) : []),
      ...(what.allReactions ? upTo(unread.reactions) : []),
    ])
    if (cleared.size === 0) return
    for (const id of what.messageIds ?? []) {
      unread.mentions.delete(id)
      unread.reactions.delete(id)
    }
    if (what.allMentions) for (const id of upTo(unread.mentions)) unread.mentions.delete(id)
    if (what.allReactions) for (const id of upTo(unread.reactions)) unread.reactions.delete(id)
    this.tell(chatId, { clearedMessageIds: Array.from(cleared) })
  }

  private tell(chatId: bigint, ids: { unreadMentionIds?: bigint[]; unreadReactionIds?: bigint[]; clearedMessageIds?: bigint[] }) {
    const update = this.model.record({
      oneofKind: "unreadActivity",
      unreadActivity: { peerId: chatPeer(chatId), ...this.counts(chatId), unreadMentionIds: [], unreadReactionIds: [], clearedMessageIds: [], ...ids },
    })
    this.model.push([update], "durable")
    this.model.changed(chatId, true)
  }

  private isForAccount(message: ModelMessage, extras = extrasOf(message)): boolean {
    const { model } = this
    const self = model.selfUserId
    // A direct message is for the account as it is.
    if (message.fromId === self || model.plan(message.chatId)?.peerUserId != null) return false
    const mentioned = extras?.entities?.some(
      ({ type, entity }) => type === MessageEntity_Type.MENTION && entity.oneofKind === "mention" && entity.mention.userId === self,
    )
    return mentioned || (message.replyToMsgId != null && model.storedMessage(message.chatId, message.replyToMsgId)?.fromId === self)
  }

  /** Seeded ones are found once, among the messages not read. */
  private unreadOf(chatId: bigint): Unread {
    let unread = this.unread.get(chatId)
    if (!unread) {
      unread = { mentions: new Set(), reactions: new Set() }
      this.unread.set(chatId, unread)
      const plan = this.model.plan(chatId)
      const messages = this.model.lazy(chatId)
      if (plan && messages) {
        for (const id of messages.idsAfter(plan.readMaxId, plan.count - Number(plan.readMaxId))) {
          const message = messages.peek(id)
          if (message && id <= BigInt(plan.count) && this.isForAccount(message)) unread.mentions.add(id)
        }
      }
    }
    return unread
  }

  persisted(chatId: bigint): DemoUnreadActivity | undefined {
    const unread = this.unread.get(chatId)
    return unread && { mentions: Array.from(unread.mentions, String), reactions: Array.from(unread.reactions, String) }
  }

  restore(chatId: bigint, state: DemoUnreadActivity) {
    this.unread.set(chatId, { mentions: new Set(state.mentions.map(BigInt)), reactions: new Set(state.reactions.map(BigInt)) })
  }
}
