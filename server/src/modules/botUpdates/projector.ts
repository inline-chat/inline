import type {
  BotActivationReason,
  BotAgent,
  BotAttachment,
  BotEventChat,
  BotEventMessage,
  BotFile,
  BotFormSubmission,
  BotFormValue,
  BotMedia,
  BotMessageAction,
  BotMessageActionOptions,
  BotMessageReaction,
  BotPeerId,
  BotReaction,
  BotUser,
} from "@inline-chat/bot-api-types"
import { AgentGrantRequirement, MessageAction_Style, type MessageAction, type MessageActions, type MessageEntities, type MessageFormSubmission } from "@inline-chat/protocol/core"
import { BotUpdatesModel } from "@in/server/db/models/botUpdates"
import { BotAgentsModel } from "@in/server/db/models/botAgents"
import { chatAgentContext } from "@in/server/modules/agentConfiguration"
import { MessageModel, type DbFullMessage } from "@in/server/db/models/messages"
import { UsersModel } from "@in/server/db/models/users"
import type { DbChat, DbUser } from "@in/server/db/schema"
import { encodeBotEntities, type BotUserJson } from "@in/server/controllers/bot/entityCodec"
import { botGrantRequirement, encodeBotRichMessageFromStored } from "@in/server/controllers/bot/richContent"
import type { UpdateGroup } from "@in/server/modules/updates"
import { applicationBackgroundWork } from "@in/server/lifecycle/backgroundWork"
import { Log } from "@in/server/utils/log"
import { isSubthreadParentMessage } from "@in/server/modules/subthreads"
import { canMessageBot } from "@in/server/modules/agents/access"
import { resolveAgentAccess, satisfiesGrantRequirement } from "@in/server/modules/agents/grants"
import { botChainExhausted } from "@in/server/modules/agents/botChain"

const log = new Log("botUpdates.projector")

const unixSeconds = (value: Date | number) =>
  value instanceof Date ? Math.floor(value.getTime() / 1_000) : Number(value)

const botOwnerId = (user: DbUser): number | undefined =>
  user.bot === true && user.botCreatorId != null ? user.botCreatorId : undefined

const toUser = (user: DbUser | BotUserJson): BotUser => ({
  id: user.id,
  is_bot: "bot" in user ? Boolean(user.bot) : user.is_bot,
  username: user.username ?? undefined,
  first_name: "firstName" in user ? user.firstName ?? undefined : user.first_name,
  last_name: "lastName" in user ? user.lastName ?? undefined : user.last_name,
  owner_id: "botCreatorId" in user ? botOwnerId(user) : user.owner_id,
})

const toEventChat = (chat: DbChat): BotEventChat => ({
  chat_id: chat.id,
  type: chat.type === "private" ? "user" : "thread",
  title: chat.title ?? undefined,
  space_id: chat.spaceId ?? undefined,
  is_public: chat.publicThread ?? undefined,
  parent_chat_id: chat.parentChatId ?? undefined,
  number: chat.threadNumber ?? undefined,
  emoji: chat.emoji ?? undefined,
  agent_context: (() => {
    const context = chatAgentContext(chat)
    if (!context) return undefined
    return {
      bot_user_id: Number(context.botUserId),
      agent_id: context.agentId === undefined ? undefined : Number(context.agentId),
      configuration: context.configuration
        ? {
            project_id: context.configuration.projectId,
            model_id: context.configuration.modelId,
            reasoning_effort_id: context.configuration.reasoningEffortId,
          }
        : undefined,
    }
  })(),
})

const mentionTargets = (entities: MessageEntities | null | undefined): number[] =>
  (entities?.entities ?? []).flatMap((entity) => {
    if (entity.entity.oneofKind === "mention") return [Number(entity.entity.mention.userId)]
    return []
  })

const mentionsExactBoundTarget = (
  entities: MessageEntities | null | undefined,
  context: ReturnType<typeof chatAgentContext>,
): boolean => context !== undefined && (entities?.entities ?? []).some((entity) => {
  if (entity.entity.oneofKind !== "mention") return false
  const mention = entity.entity.mention
  return Number(mention.userId) === Number(context.botUserId) && mention.agentId === context.agentId
})

export const agentMentionTarget = (
  entities: MessageEntities | null | undefined,
  botUserId: number,
): number | undefined => {
  for (const entity of entities?.entities ?? []) {
    if (entity.entity.oneofKind !== "mention") continue
    if (Number(entity.entity.mention.userId) !== botUserId) continue
    if (entity.entity.mention.agentId !== undefined) return Number(entity.entity.mention.agentId)
  }
  return undefined
}

export const agentMentionTargetForChat = (
  entities: MessageEntities | null | undefined,
  botUserId: number,
  chat: DbChat,
): number | undefined => {
  const boundContext = chatAgentContext(chat)
  if (Number(boundContext?.botUserId) !== botUserId) {
    return agentMentionTarget(entities, botUserId)
  }
  return boundContext?.agentId === undefined ? undefined : Number(boundContext.agentId)
}

const toAgent = (agent: import("@inline-chat/protocol/core").BotAgent): BotAgent => ({
  id: Number(agent.id),
  bot_user_id: Number(agent.botUserId),
  name: agent.name,
  handle: agent.handle,
  emoji: agent.emoji,
  description: agent.description,
  skill_key: agent.skillKey,
  instructions: agent.instructions,
})

const activatedAgents = async (
  chat: DbChat,
  entities: MessageEntities | null | undefined,
  botUserIds: number[],
): Promise<Map<number, BotAgent>> => {
  const agentIdByBotUserId = new Map<number, number>()
  for (const botUserId of botUserIds) {
    const agentId = agentMentionTargetForChat(entities, botUserId, chat)
    if (agentId !== undefined) agentIdByBotUserId.set(botUserId, agentId)
  }
  if (agentIdByBotUserId.size === 0) return new Map()

  const agentsById = await BotAgentsModel.getMany([...new Set(agentIdByBotUserId.values())])
  const result = new Map<number, BotAgent>()
  for (const [botUserId, agentId] of agentIdByBotUserId) {
    const agent = agentsById.get(agentId)
    if (agent && Number(agent.botUserId) === botUserId) result.set(botUserId, toAgent(agent))
  }
  return result
}

const commandTargets = (entities: MessageEntities | null | undefined): number[] =>
  (entities?.entities ?? []).flatMap((entity) => {
    if (entity.entity.oneofKind === "botCommand") return [Number(entity.entity.botCommand.botUserId)]
    return []
  })

export const encodeBotActions = (actions: MessageActions | null | undefined): BotMessageAction[][] | undefined =>
  actions?.rows.map((row) => row.actions.flatMap<BotMessageAction>((action) => {
    const base = { action_id: action.actionId, text: action.text, ...botActionOptions(action) }
    switch (action.action.oneofKind) {
      case "copyText":
        return [{ ...base, type: "copy_text", copy_text: action.action.copyText.text }]
      case "openUrl":
        return [{ ...base, type: "open_url", url: action.action.openUrl.url }]
      case "compose":
        return [{ ...base, type: "compose", compose_text: action.action.compose.text }]
      case "openLink": {
        const { peerId, messageId } = action.action.openLink
        return [{
          ...base,
          type: "open_link",
          ...(peerId?.type.oneofKind === "chat" ? { chat_id: Number(peerId.type.chat.chatId) } : {}),
          ...(peerId?.type.oneofKind === "user" ? { user_id: Number(peerId.type.user.userId) } : {}),
          ...(messageId === undefined ? {} : { message_id: Number(messageId) }),
        }]
      }
      case "callback": {
        const bytes = Buffer.from(action.action.callback.data)
        const text = bytes.toString("utf8")
        return [Buffer.from(text, "utf8").equals(bytes)
          ? { ...base, type: "callback", callback_data: text }
          : { ...base, type: "callback", callback_data_base64: bytes.toString("base64") }]
      }
      case undefined:
        return []
      default:
        action.action satisfies never
        return []
    }
  }))

function botActionOptions(action: MessageAction): BotMessageActionOptions {
  return {
    ...(action.subtitle === undefined ? {} : { subtitle: action.subtitle }),
    ...(action.style === MessageAction_Style.PRIMARY ? { style: "primary" as const } : {}),
    ...(action.style === MessageAction_Style.DESTRUCTIVE ? { style: "destructive" as const } : {}),
    ...(action.confirm
      ? {
          confirm: {
            title: action.confirm.title,
            ...(action.confirm.text === undefined ? {} : { text: action.confirm.text }),
            ...(action.confirm.confirmText === undefined ? {} : { confirm_text: action.confirm.confirmText }),
          },
        }
      : {}),
    ...(botGrantRequirement(action.requiredGrant) ? { required_grant: botGrantRequirement(action.requiredGrant) } : {}),
  }
}

const toFile = (file: {
  fileUniqueId: string
  mimeType?: string | null
  fileSize?: number | null
  width?: number | null
  height?: number | null
  videoDuration?: number | null
}): BotFile => ({
  file_id: file.fileUniqueId,
  mime_type: file.mimeType ?? undefined,
  file_size: file.fileSize ?? undefined,
  width: file.width ?? undefined,
  height: file.height ?? undefined,
  duration: file.videoDuration ?? undefined,
})

const photoFile = (photo: DbFullMessage["photo"]): BotFile | undefined => {
  const size = photo?.photoSizes?.reduce((best, candidate) => {
    const area = (candidate.width ?? 0) * (candidate.height ?? 0)
    const bestArea = (best?.width ?? 0) * (best?.height ?? 0)
    return area >= bestArea ? candidate : best
  }, photo.photoSizes[0])
  return size?.file ? { ...toFile(size.file), width: size.width ?? undefined, height: size.height ?? undefined } : undefined
}

export const encodeBotMedia = (message: DbFullMessage): BotMedia | undefined => {
  const photo = photoFile(message.photo)
  if (photo) return { type: "photo", file: photo }
  if (message.video) return {
    type: "video",
    file: { ...toFile(message.video.file), width: message.video.width ?? undefined, height: message.video.height ?? undefined, duration: message.video.duration ?? undefined },
    thumbnail: photoFile(message.video.photo),
    is_animated: message.video.isAnimated,
    has_audio: message.video.hasAudio ?? undefined,
  }
  if (message.document) return {
    type: "document",
    file: { ...toFile(message.document.file), file_name: message.document.fileName ?? undefined },
    thumbnail: photoFile(message.document.photo),
  }
  if (message.voice) return {
    type: "voice",
    file: { ...toFile(message.voice.file), duration: message.voice.duration ?? undefined },
    waveform_base64: message.voice.waveform ? Buffer.from(message.voice.waveform).toString("base64") : undefined,
  }
  if (message.mediaType === "nudge") return { type: "nudge" }
  return undefined
}

/** Link previews. Other attachments have no Bot API type. */
export const encodeBotAttachments = (attachments: DbFullMessage["messageAttachments"]): BotAttachment[] | undefined => {
  const previews = (attachments ?? []).flatMap<BotAttachment>(({ linkEmbed }) =>
    linkEmbed?.url
      ? [{
          type: "url_preview",
          url: linkEmbed.url,
          title: linkEmbed.title ?? undefined,
          description: linkEmbed.description ?? undefined,
          image: photoFile(linkEmbed.photo ?? null),
        }]
      : [],
  )
  return previews.length > 0 ? previews : undefined
}

/** One entry per emoji. */
export const encodeBotReactions = (
  reactions: ReadonlyArray<{ emoji: string; userId: number | bigint }> | undefined,
  botUserId: number,
): BotMessageReaction[] | undefined => {
  const byEmoji = new Map<string, BotMessageReaction>()
  for (const { emoji, userId } of reactions ?? []) {
    const entry = byEmoji.get(emoji)
    const chosen = Number(userId) === botUserId
    byEmoji.set(emoji, { emoji, count: (entry?.count ?? 0) + 1, chosen: chosen || entry?.chosen === true })
  }
  return byEmoji.size > 0 ? [...byEmoji.values()] : undefined
}

async function loadUsers(ids: number[]): Promise<Map<number, BotUserJson>> {
  const rows = await UsersModel.getUsersWithPhotos(Array.from(new Set(ids.filter((id) => id > 0))))
  return new Map(rows.map(({ user }) => [user.id, {
    id: user.id,
    is_bot: Boolean(user.bot),
    username: user.username ?? undefined,
    first_name: user.firstName ?? undefined,
    last_name: user.lastName ?? undefined,
    owner_id: botOwnerId(user),
  }]))
}

const messageReference = (
  message: DbFullMessage,
  chatRow: DbChat,
  chat: BotEventChat,
  users: Map<number, BotUserJson>,
  botUserId: number,
) => {
  const peerId: BotPeerId = chat.type === "user"
    ? { user_id: privateChatPeerUserId(chatRow, botUserId) }
    : { chat_id: chat.chat_id }
  const richMessage = encodeBotRichMessageFromStored({
    text: message.text,
    blockContent: message.blockContent,
    blockContentPhotos: message.blockContentPhotos,
    entities: message.entities,
    usersById: users,
  })
  return {
    message_id: message.messageId,
    peer_id: peerId,
    chat_id: message.chatId,
    peer: chat.type === "user"
      ? { user_id: privateChatPeerUserId(chatRow, botUserId) }
      : { thread_id: chat.chat_id },
    from_id: message.fromId,
    from: toUser(users.get(message.fromId) ?? message.from),
    date: unixSeconds(message.date),
    edit_date: message.editDate ? unixSeconds(message.editDate) : undefined,
    text: message.text ?? undefined,
    entities: richMessage ? undefined : encodeBotEntities(message.entities, { usersById: users }),
    rich_message: richMessage,
    media: encodeBotMedia(message),
    actions: encodeBotActions(message.actions),
  }
}

const privateChatPeerUserId = (chat: DbChat, botUserId: number): number => {
  if (chat.minUserId === botUserId) return chat.maxUserId ?? botUserId
  if (chat.maxUserId === botUserId) return chat.minUserId ?? botUserId
  return botUserId
}

async function loadEventMessageUsers(message: DbFullMessage, reply: DbFullMessage | null) {
  return loadUsers([
    message.fromId,
    ...mentionTargets(message.entities),
    ...(reply ? [reply.fromId, ...mentionTargets(reply.entities)] : []),
  ])
}

function eventMessage(
  chatRow: DbChat,
  message: DbFullMessage,
  reply: DbFullMessage | null,
  users: Map<number, BotUserJson>,
  botUserId: number,
): BotEventMessage {
  const chat = toEventChat(chatRow)
  return {
    ...messageReference(message, chatRow, chat, users, botUserId),
    chat,
    reply_to_message: reply ? messageReference(reply, chatRow, chat, users, botUserId) : undefined,
  }
}

export const hasConsumableAgentContent = (message: BotEventMessage): boolean => Boolean(
  message.text?.trim() ||
  message.rich_message ||
  (message.media && message.media.type !== "nudge")
)

const requiresActivatedAgent = (chat: DbChat, botUserId: number): boolean => {
  const context = chatAgentContext(chat)
  return Number(context?.botUserId) === botUserId && context?.agentId !== undefined
}

export const hasResolvedBoundAgent = (
  chat: DbChat,
  botUserId: number,
  activatedAgent: BotAgent | undefined,
): boolean => !requiresActivatedAgent(chat, botUserId) || activatedAgent !== undefined

export const activationReason = (input: {
  stream: { botUserId: number; messageTrigger: string }
  chat: DbChat
  message: DbFullMessage
  reply: DbFullMessage | null
  sourceChatId?: number
}): BotActivationReason | undefined => {
  const explicitlyMentioned = mentionTargets(input.message.entities).includes(input.stream.botUserId)
  if (input.message.fromId === input.stream.botUserId) {
    const context = chatAgentContext(input.chat)
    return mentionsExactBoundTarget(input.message.entities, context) &&
      input.sourceChatId !== undefined &&
      input.sourceChatId !== input.chat.id &&
      Number(context?.botUserId) === input.stream.botUserId
      ? "mention"
      : undefined
  }
  if (input.message.from.bot) {
    const context = chatAgentContext(input.chat)
    const targetsBoundProvider = Number(context?.botUserId) === input.stream.botUserId
    return (targetsBoundProvider
      ? mentionsExactBoundTarget(input.message.entities, context)
      : explicitlyMentioned)
      ? "mention"
      : undefined
  }
  if (commandTargets(input.message.entities).includes(input.stream.botUserId)) return "command"
  if (explicitlyMentioned) return "mention"
  if (input.reply?.fromId === input.stream.botUserId) return "reply"
  if (input.chat.type === "private") return "direct"
  if (Number(chatAgentContext(input.chat)?.botUserId) === input.stream.botUserId) return "all"
  return input.stream.messageTrigger === "all" ? "all" : undefined
}

/**
 * A bot owned by someone else may address your bot where you, the owner, can
 * see the conversation, or where your bot's access list lets it (or the person
 * it acts for) use your bot. Otherwise anyone could create a private thread
 * with their own bot and yours and drive your bot without your permission.
 */
export const foreignBotActivationAllowed = (input: {
  senderBotOwnerId: number | null
  targetBotOwnerId: number | null
  recipientUserIds: readonly number[]
  /** The sender may invoke the target through its own or its owner's grant. */
  senderCanInvoke?: boolean
}): boolean =>
  (input.senderBotOwnerId !== null && input.senderBotOwnerId === input.targetBotOwnerId) ||
  (input.targetBotOwnerId !== null && input.recipientUserIds.includes(input.targetBotOwnerId)) ||
  input.senderCanInvoke === true

async function botUsers(ids: number[]): Promise<Map<number, DbUser>> {
  const rows = await UsersModel.getUsersWithPhotos(Array.from(new Set(ids)))
  return new Map(rows.map(({ user }) => [user.id, user]))
}

async function senderCanInvoke(target: DbUser | undefined, sender: DbUser | undefined): Promise<boolean> {
  if (!target || !sender) return false
  const access = await resolveAgentAccess(target, sender.id, sender)
  return satisfiesGrantRequirement(access, AgentGrantRequirement.INVOKE)
}

// A DM isn't listed: sending into a bot's DM is already refused without access.
const ADDRESSING_REASONS: ReadonlySet<BotActivationReason> = new Set(["mention", "command"])

async function senderCanReach(botUserId: number, senderUserId: number): Promise<boolean> {
  const bot = await UsersModel.getUserById(botUserId)
  return bot === undefined || canMessageBot(bot, senderUserId)
}

async function messageCreated(input: {
  chat: DbChat
  messageId: number
  updateGroup: UpdateGroup
  sourceChatId?: number
}): Promise<void> {
  const [message, streams] = await Promise.all([
    MessageModel.getMessage(input.messageId, input.chat.id),
    BotUpdatesModel.getStreamsForBotUserIds(input.updateGroup.userIds),
  ])
  if (streams.length === 0) return
  if (message.systemMessage || await isSubthreadParentMessage(message.globalId)) return
  const reply = message.replyToMsgId
    ? await MessageModel.getMessage(message.replyToMsgId, input.chat.id).catch(() => null)
    : null
  const users = await loadEventMessageUsers(message, reply)
  const agentsByBotUserId = await activatedAgents(
    input.chat,
    message.entities,
    streams.map((stream) => stream.botUserId),
  )
  const bots = message.from.bot
    ? await botUsers([message.fromId, ...streams.map((stream) => stream.botUserId)])
    : undefined
  // Bots stop waking each other after a long run with no person writing.
  const chainExhausted = message.from.bot ? await botChainExhausted(input.chat.id) : false
  for (const stream of streams) {
    const reason = activationReason({
      stream,
      chat: input.chat,
      message,
      reply,
      sourceChatId: input.sourceChatId,
    })
    if (!reason) continue
    if (bots && message.fromId !== stream.botUserId && chainExhausted) {
      log.info("Bot chain limit reached; not waking bots until a person writes", {
        botUserId: stream.botUserId,
        chatId: input.chat.id,
      })
      continue
    }
    if (bots && message.fromId !== stream.botUserId && !foreignBotActivationAllowed({
      senderBotOwnerId: bots.get(message.fromId)?.botCreatorId ?? null,
      targetBotOwnerId: bots.get(stream.botUserId)?.botCreatorId ?? null,
      recipientUserIds: input.updateGroup.userIds,
    }) && !(await senderCanInvoke(bots.get(stream.botUserId), bots.get(message.fromId)))) {
      log.warn("Dropping foreign Bot activation outside the target owner's chats", {
        botUserId: stream.botUserId,
        senderBotUserId: message.fromId,
        chatId: input.chat.id,
      })
      continue
    }
    // A person addresses a bot (mention, command) only when they can reach it. Replies to the bot and chats it follows still arrive, so someone the
    // bot asked can answer it.
    if (!bots && ADDRESSING_REASONS.has(reason) && !(await senderCanReach(stream.botUserId, message.fromId))) {
      log.info("Not waking a bot for someone without access to it", {
        botUserId: stream.botUserId,
        chatId: input.chat.id,
        reason,
      })
      continue
    }
    const encoded = eventMessage(input.chat, message, reply, users, stream.botUserId)
    if (!hasConsumableAgentContent(encoded)) continue
    if (!hasResolvedBoundAgent(input.chat, stream.botUserId, agentsByBotUserId.get(stream.botUserId))) {
      log.warn("Dropping Bot activation for a missing bound Agent", {
        botUserId: stream.botUserId,
        chatId: input.chat.id,
      })
      continue
    }
    await BotUpdatesModel.recordMessageRoute({
      botUserId: stream.botUserId,
      chatId: input.chat.id,
      messageId: input.messageId,
      activationReason: reason,
    })
    await BotUpdatesModel.queue({
      botUserId: stream.botUserId,
      updateType: "message",
      payload: {
        activation_reason: reason,
        ...(agentsByBotUserId.has(stream.botUserId)
          ? { activated_agent: agentsByBotUserId.get(stream.botUserId) }
          : {}),
        message: encoded,
      },
      sourceEventId: `message:${input.chat.id}:${input.messageId}`,
    })
  }
}

async function messageEdited(input: { chat: DbChat; messageId: number }): Promise<void> {
  const routes = await BotUpdatesModel.getMessageRoutes(input.chat.id, [input.messageId])
  if (routes.length === 0) return
  const message = await MessageModel.getMessage(input.messageId, input.chat.id)
  if (message.systemMessage || await isSubthreadParentMessage(message.globalId)) return
  const reply = message.replyToMsgId
    ? await MessageModel.getMessage(message.replyToMsgId, input.chat.id).catch(() => null)
    : null
  const users = await loadEventMessageUsers(message, reply)
  const agentsByBotUserId = await activatedAgents(
    input.chat,
    message.entities,
    routes.map((route) => route.botUserId),
  )
  for (const route of routes) {
    const encoded = eventMessage(input.chat, message, reply, users, route.botUserId)
    if (!hasConsumableAgentContent(encoded)) continue
    if (!hasResolvedBoundAgent(input.chat, route.botUserId, agentsByBotUserId.get(route.botUserId))) {
      log.warn("Dropping Bot edit for a missing bound Agent", {
        botUserId: route.botUserId,
        chatId: input.chat.id,
      })
      continue
    }
    await BotUpdatesModel.queue({
      botUserId: route.botUserId,
      updateType: "edited_message",
      payload: {
        activation_reason: route.activationReason as BotActivationReason,
        ...(agentsByBotUserId.has(route.botUserId)
          ? { activated_agent: agentsByBotUserId.get(route.botUserId) }
          : {}),
        edited_message: encoded,
      },
      sourceEventId: `edit:${input.chat.id}:${input.messageId}:${message.editDate?.getTime() ?? Date.now()}`,
    })
  }
}

async function messageRoutesDeleted(input: { chatId: number; messageIds: bigint[] }): Promise<void> {
  await BotUpdatesModel.deleteMessageRoutes(input.chatId, input.messageIds.map(Number))
}

async function reactionChanged(input: {
  chat: DbChat
  messageId: number
  actorUserId: number
  emoji: string
  added: boolean
}): Promise<void> {
  const [routes, actors] = await Promise.all([
    BotUpdatesModel.getMessageRoutes(input.chat.id, [input.messageId]),
    UsersModel.getUsersWithPhotos([input.actorUserId]),
  ])
  const actor = actors[0]?.user
  if (!actor) return
  const reaction: BotReaction[] = [{ emoji: input.emoji }]
  for (const route of routes) {
    await BotUpdatesModel.queue({
      botUserId: route.botUserId,
      updateType: "message_reaction",
      payload: {
        activation_reason: route.activationReason as BotActivationReason,
        message_reaction: {
          chat: toEventChat(input.chat), message_id: input.messageId, actor: toUser(actor),
          date: Math.floor(Date.now() / 1_000),
          old_reaction: input.added ? [] : reaction,
          new_reaction: input.added ? reaction : [],
        },
      },
    })
  }
}

async function actionInvoked(input: {
  botUserId: number
  chat: DbChat
  messageId: number
  actorUserId: number
  actionId: string
  interactionId: bigint
  data: Uint8Array
  /** Stored copy: secret values are already redacted. */
  form?: MessageFormSubmission
  /** A widget's `inline.action(name, payload)`, with the payload parsed. */
  widgetCall?: { name: string; payload: unknown }
}): Promise<void> {
  const actor = (await UsersModel.getUsersWithPhotos([input.actorUserId]))[0]?.user
  if (!actor) return
  const bytes = Buffer.from(input.data)
  const value = bytes.toString("utf8")
  await BotUpdatesModel.queue({
    botUserId: input.botUserId,
    updateType: "message_action",
    payload: {
      activation_reason: "action",
      message_action: {
        interaction_id: Number(input.interactionId), chat: toEventChat(input.chat),
        message_id: input.messageId, actor: toUser(actor), date: Math.floor(Date.now() / 1_000),
        action: input.widgetCall
          ? { action_id: input.actionId }
          : Buffer.from(value, "utf8").equals(bytes)
            ? { action_id: input.actionId, callback_data: value }
            : { action_id: input.actionId, callback_data_base64: bytes.toString("base64") },
        ...(input.form ? { form: botFormSubmission(input.form) } : {}),
        ...(input.widgetCall
          ? { widget_call: { name: input.widgetCall.name, ...(input.widgetCall.payload === undefined ? {} : { payload: input.widgetCall.payload }) } }
          : {}),
      },
    },
    sourceEventId: `action:${input.botUserId}:${input.interactionId}`,
  })
}

/** Secret fields appear as redacted; HTTP bots never receive their values. */
function botFormSubmission(form: MessageFormSubmission): BotFormSubmission {
  return {
    values: form.values.map((value): BotFormValue => {
      if (value.redacted) return { field_id: value.fieldId, redacted: true }
      switch (value.value.oneofKind) {
        case "text": return { field_id: value.fieldId, text: value.value.text }
        case "selection": return {
          field_id: value.fieldId,
          option_ids: value.value.selection.optionIds,
          ...(value.value.selection.otherText === undefined ? {} : { other_text: value.value.selection.otherText }),
        }
        case "toggle": return { field_id: value.fieldId, toggle: value.value.toggle }
        case "number": return { field_id: value.fieldId, number: value.value.number }
        default: return { field_id: value.fieldId }
      }
    }),
  }
}

async function participationChanged(input: {
  botUserId: number
  chat: DbChat
  actorUserId: number
  added: boolean
}): Promise<void> {
  const [bot, actor] = await Promise.all([
    UsersModel.getUserById(input.botUserId),
    UsersModel.getUserById(input.actorUserId),
  ])
  if (!bot?.bot) return
  await BotUpdatesModel.queue({
    botUserId: input.botUserId,
    updateType: "bot_participation",
    payload: {
      bot_participation: {
        chat: toEventChat(input.chat),
        actor: actor ? toUser(actor) : undefined,
        date: Math.floor(Date.now() / 1_000),
        status: input.added ? "added" : "removed",
      },
    },
  })
}

const safely = <T extends unknown[]>(name: string, fn: (...args: T) => Promise<void>) =>
  (...args: T): void => {
    const work = fn(...args).catch((error) => log.error(`Failed to project ${name}`, { error }))
    applicationBackgroundWork.track(work)
  }

export const BotUpdateProjector = {
  messageCreated: safely("message", messageCreated),
  messageEdited: safely("edited message", messageEdited),
  messageRoutesDeleted: safely("deleted message routes", messageRoutesDeleted),
  reactionChanged: safely("reaction", reactionChanged),
  actionInvoked: safely("message action", actionInvoked),
  participationChanged: safely("bot participation", participationChanged),
}
