import { timingSafeEqual } from "node:crypto"
import { InlineBotClient } from "@inline-chat/bot-client"
import type {
  BotApiEnvelope,
  BotMessage,
  BotUser,
  BotUpdate,
  BotTargetInput,
  BotFile,
  SendMessageParams,
} from "@inline-chat/bot-api-types"
import {
  Message,
  NotImplementedError,
  RateLimitError,
  defaultEmojiResolver,
  stringifyMarkdown,
  type Adapter,
  type AdapterPostableMessage,
  type Author,
  type ChatInstance,
  type EmojiValue,
  type FetchOptions,
  type FormattedContent,
  type WebhookOptions,
  type Attachment,
} from "chat"

import { messageToFormatted } from "./markdown.js"
export { messageToMarkdown } from "./markdown.js"
import { isInlineUpdate } from "./updates.js"
import { cardActionId, outboundFiles, renderContent, type OutboundFile } from "./content.js"

export interface InlineAdapterConfig {
  token: string
  /** Must match setWebhook.secret_token. Required; unauthenticated webhooks are never accepted. */
  webhookSecret: string
  baseUrl?: string
  fetch?: typeof fetch
}

type OutboundMedia = NonNullable<SendMessageParams["media"]>

export type InlineThreadId = { kind: "chat" | "user"; id: string }

export class InlineApiError extends Error {
  constructor(readonly code: number, readonly description: string) {
    super(`Inline Bot API (${code}): ${description}`)
    this.name = "InlineApiError"
  }
}

function result<T>(response: BotApiEnvelope<T>): T {
  if (response.ok) return response.result
  if (response.error_code === 429) {
    throw new RateLimitError(
      response.description,
      response.parameters?.retry_after === undefined ? undefined : response.parameters.retry_after * 1000,
    )
  }
  throw new InlineApiError(response.error_code, response.description)
}

/** Waits before the second and third attempt at an edit. */
const editRetryDelaysMs = [500, 1500]

/** How long to wait before repeating a failed edit, or undefined when repeating cannot help. */
function editRetryDelayMs(error: unknown, attempt: number): number | undefined {
  const delay = editRetryDelaysMs[attempt]
  if (delay === undefined) return undefined
  if (error instanceof RateLimitError) return error.retryAfterMs ?? delay
  if (error instanceof InlineApiError && error.code < 500) return undefined
  return delay
}

function id(value: string): string {
  if (!/^[1-9]\d*$/.test(value) || BigInt(value) > 4_503_599_627_370_495n) {
    throw new Error("Invalid Inline ID")
  }
  return value
}

/** Each Inline conversation, including a native reply thread, has its own Chat SDK thread. */
export class InlineAdapter implements Adapter<InlineThreadId, BotMessage> {
  readonly name = "inline"
  readonly lockScope = "thread" as const
  readonly client: InlineBotClient
  userName = "inline-bot"
  botUserId?: string
  private chat?: ChatInstance
  private readonly secret: Buffer
  private readonly fetchImpl: typeof fetch

  constructor(config: InlineAdapterConfig) {
    if (!config.token.trim()) throw new Error("Inline bot token is required")
    if (!config.webhookSecret || Buffer.byteLength(config.webhookSecret) > 256) {
      throw new Error("Inline webhook secret must contain 1–256 bytes")
    }
    this.secret = Buffer.from(config.webhookSecret)
    this.fetchImpl = config.fetch ?? fetch
    this.client = new InlineBotClient({
      token: config.token,
      ...(config.baseUrl ? { baseUrl: config.baseUrl } : {}),
      ...(config.fetch ? { fetch: config.fetch } : {}),
    })
  }

  async initialize(chat: ChatInstance): Promise<void> {
    this.chat = chat
    // Chat SDK never retries a failed initialize, so one failed request here would break the bot
    // until a restart. The next webhook looks the identity up again.
    try {
      await this.identify(chat)
    } catch (error) {
      chat.getLogger(this.name).warn("Could not load the bot profile; retrying on the next webhook", error)
    }
  }

  private async identify(chat: ChatInstance): Promise<void> {
    const { user } = result(await this.client.getMe())
    this.botUserId = String(user.id)
    this.userName = user.username ?? chat.getUserName()
  }

  encodeThreadId(thread: InlineThreadId): string {
    if (thread.kind !== "chat" && thread.kind !== "user") throw new Error("Invalid Inline peer kind")
    return `inline:${thread.kind}:${id(thread.id)}`
  }

  decodeThreadId(threadId: string): InlineThreadId {
    const match = /^inline:(chat|user):([1-9]\d*)$/.exec(threadId)
    if (!match) throw new Error("Invalid Inline thread ID")
    return { kind: match[1] as "chat" | "user", id: id(match[2]!) }
  }

  private messageId(threadId: string, nativeId: number): string {
    return `${threadId}:${nativeId}`
  }

  private nativeMessageId(threadId: string, messageId: string): string {
    if (!messageId.startsWith(`${threadId}:`)) throw new Error("Inline message belongs to a different conversation")
    return id(messageId.slice(threadId.length + 1))
  }

  private target(threadId: string): BotTargetInput {
    const peer = this.decodeThreadId(threadId)
    return peer.kind === "user" ? { user_id: peer.id } : { chat_id: peer.id }
  }

  private threadId(raw: BotMessage): string {
    return raw.peer_id.user_id !== undefined
      ? this.encodeThreadId({ kind: "user", id: String(raw.peer_id.user_id) })
      : this.encodeThreadId({ kind: "chat", id: String(raw.peer_id.chat_id) })
  }

  channelIdFromThreadId(threadId: string): string {
    this.decodeThreadId(threadId)
    return threadId
  }

  isDM(threadId: string): boolean {
    return this.decodeThreadId(threadId).kind === "user"
  }
  async openDM(userId: string): Promise<string> {
    return this.encodeThreadId({ kind: "user", id: userId })
  }

  private author(user: BotUser): Author {
    return {
      userId: String(user.id),
      userName: user.username ?? String(user.id),
      fullName: [user.first_name, user.last_name].filter(Boolean).join(" ") || user.username || String(user.id),
      isBot: user.is_bot,
      isMe: String(user.id) === this.botUserId,
    }
  }

  parseMessage(raw: BotMessage): Message<BotMessage> {
    const text = raw.text ?? ""
    return new Message({
      id: this.messageId(this.threadId(raw), raw.message_id),
      threadId: this.threadId(raw),
      text,
      raw,
      formatted: messageToFormatted(raw),
      author: this.author(raw.from),
      isMention:
        raw.entities?.some((entity) => entity.type === "text_mention" && String(entity.user?.id) === this.botUserId) ??
        false,
      metadata: {
        dateSent: new Date(raw.date * 1000),
        edited: raw.edit_date !== undefined,
        ...(raw.edit_date !== undefined ? { editedAt: new Date(raw.edit_date * 1000) } : {}),
      },
      ...(raw.reply_to_message ? { replyTo: this.parseMessage(raw.reply_to_message) } : {}),
      attachments: this.messageAttachments(raw),
    })
  }

  renderFormatted(content: FormattedContent): string {
    return stringifyMarkdown(content)
  }

  private messageAttachments(raw: BotMessage): Attachment[] {
    const attachments: Attachment[] = []
    // getFile authorizes a received file through the message that carries it.
    const chatId = raw.chat?.chat_id ?? raw.peer_id.chat_id ?? raw.chat_id
    const location = chatId !== undefined ? { chatId: String(chatId), messageId: String(raw.message_id) } : {}
    const append = (file: BotFile, kind: string) => attachments.push(this.attachment(
      file, kind === "photo" ? "image" : kind === "voice" ? "audio" : kind === "video" ? "video" : "file", location,
    ))
    if (raw.media && "file" in raw.media) append(raw.media.file, raw.media.type)
    return attachments
  }

  private attachment(
    file: BotFile,
    type: Attachment["type"],
    location: { chatId?: string; messageId?: string },
  ): Attachment {
    return this.rehydrateAttachment({
      type,
      name: file.file_name,
      mimeType: file.mime_type,
      size: file.file_size,
      width: file.width,
      height: file.height,
      fetchMetadata: { fileId: file.file_id, ...location },
    })
  }

  rehydrateAttachment(attachment: Attachment): Attachment {
    const fileId = attachment.fetchMetadata?.fileId
    if (!fileId) return attachment
    const chatId = attachment.fetchMetadata?.chatId
    const messageId = attachment.fetchMetadata?.messageId
    const location = chatId && messageId ? { chat_id: chatId, message_id: messageId } : {}
    return {
      ...attachment,
      fetchData: async () => {
        const { file } = result(await this.client.getFile({ file_id: fileId, ...location }))
        if (!file.download_url) throw new Error("Inline did not return a file download URL")
        // Refresh the signed URL on each download; never attach the bot authorization header.
        const response = await this.fetchImpl(file.download_url, { signal: AbortSignal.timeout(60_000) })
        if (!response.ok) throw new Error(`Inline file download failed (${response.status})`)
        return response.arrayBuffer()
      },
    }
  }

  private async upload(file: OutboundFile): Promise<OutboundMedia> {
    if (file.data.type === "image/jpeg" || file.data.type === "image/png") {
      const photo = await this.client.uploadFile({ type: "photo", file: file.data, file_name: file.name })
      if (photo.ok) return { type: "photo", file_id: photo.result.file.file_id }
      // Images over the photo size or dimension limits still go out as files.
    }
    const document = result(await this.client.uploadFile({ type: "document", file: file.data, file_name: file.name }))
    return { type: "document", file_id: document.file.file_id }
  }

  private async send(threadId: string, message: AdapterPostableMessage, replyId?: string) {
    const target = this.target(threadId)
    const content = renderContent(message)
    // Upload everything first, so a failed upload does not leave half a post behind.
    const media: OutboundMedia[] = []
    for (const file of outboundFiles(message)) media.push(await this.upload(file))
    const { message: raw } = result(
      await this.client.sendMessage({
        ...target,
        ...content,
        ...(media[0] ? { media: media[0] } : {}),
        ...(replyId ? { reply_to_message_id: replyId } : {}),
      }),
    )
    // Inline messages carry one file each. The first message is already posted, so failing here
    // would lose its ID and make a caller that retries post it twice.
    let sent = 1
    try {
      for (; sent < media.length; sent++) result(await this.client.sendMessage({ ...target, media: media[sent]! }))
    } catch (error) {
      this.chat?.getLogger(this.name).warn(`Could not send ${media.length - sent} of ${media.length} files`, error)
    }
    return { id: this.messageId(threadId, raw.message_id), threadId, raw }
  }

  async postMessage(threadId: string, message: AdapterPostableMessage) {
    return this.send(threadId, message)
  }

  async reply(threadId: string, messageId: string, message: AdapterPostableMessage) {
    return this.send(threadId, message, this.nativeMessageId(threadId, messageId))
  }

  async postChannelMessage(channelId: string, message: AdapterPostableMessage) {
    return this.postMessage(channelId, message)
  }

  async editMessage(threadId: string, messageId: string, message: AdapterPostableMessage) {
    if (typeof message !== "string" && "files" in message && message.files?.length) {
      throw new NotImplementedError("Inline adapter 0.1 does not support replacing message attachments")
    }
    const content = renderContent(message)
    const target = { ...this.target(threadId), message_id: this.nativeMessageId(threadId, messageId) }
    // A streamed answer ends with an edit; losing it would leave the text cut off for good.
    // Repeating the same text is safe, unlike repeating a send.
    for (let attempt = 0; ; attempt++) {
      try {
        const { message: raw } = result(await this.client.editMessageText({ ...target, actions: [], ...content }))
        return { id: this.messageId(threadId, raw.message_id), threadId, raw }
      } catch (error) {
        const delay = editRetryDelayMs(error, attempt)
        if (delay === undefined) throw error
        await new Promise((resolve) => setTimeout(resolve, delay))
      }
    }
  }

  async deleteMessage(threadId: string, messageId: string): Promise<void> {
    result(
      await this.client.deleteMessage({
        ...this.target(threadId),
        message_id: this.nativeMessageId(threadId, messageId),
      }),
    )
  }

  async addReaction(threadId: string, messageId: string, emoji: EmojiValue | string): Promise<void> {
    result(
      await this.client.sendReaction({
        ...this.target(threadId),
        message_id: this.nativeMessageId(threadId, messageId),
        emoji: defaultEmojiResolver.toGChat(emoji),
      }),
    )
  }

  async removeReaction(threadId: string, messageId: string, emoji: EmojiValue | string): Promise<void> {
    result(
      await this.client.deleteReaction({
        ...this.target(threadId),
        message_id: this.nativeMessageId(threadId, messageId),
        emoji: defaultEmojiResolver.toGChat(emoji),
      }),
    )
  }

  async startTyping(threadId: string): Promise<void> {
    result(await this.client.sendChatAction({ ...this.target(threadId), action: "typing" }))
  }

  async endTyping(threadId: string): Promise<void> {
    result(await this.client.sendChatAction({ ...this.target(threadId), action: "cancel" }))
  }

  async fetchMessage(threadId: string, messageId: string) {
    const { messages } = result(
      await this.client.getMessages({
        ...this.target(threadId),
        message_ids: [this.nativeMessageId(threadId, messageId)],
      }),
    )
    return messages[0] ? this.parseMessage(messages[0]) : null
  }

  async fetchMessages(threadId: string, options: FetchOptions = {}) {
    const limit = options.limit ?? 50
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error("Inline history limit must be 1–100")
    if (options.direction === "forward") return this.fetchForward(threadId, limit, options.cursor)
    const sorted = await this.history(threadId, limit, options.cursor ? id(options.cursor) : undefined)
    return {
      messages: sorted.map((message) => this.parseMessage(message)),
      // A page can exceed the limit, because Inline never splits an album.
      ...(sorted.length >= limit ? { nextCursor: String(sorted[0]!.message_id) } : {}),
    }
  }

  /** The newest `limit` messages before a message ID, oldest first. */
  private async history(threadId: string, limit: number, before?: string): Promise<BotMessage[]> {
    const { messages } = result(
      await this.client.getChatHistory({
        ...this.target(threadId),
        limit,
        ...(before ? { offset_message_id: before } : {}),
      }),
    )
    return [...messages].sort((a, b) => a.message_id - b.message_id)
  }

  /**
   * Inline only pages backward. Message IDs count up from 1 in each chat, so the page before
   * `after + limit + 1` holds every message in the next `limit` IDs.
   */
  private async fetchForward(threadId: string, limit: number, cursor?: string) {
    const newest = (await this.history(threadId, 1)).at(-1)?.message_id ?? 0
    for (let after = cursor ? Number(id(cursor)) : 0; after < newest; after += limit) {
      const page = (await this.history(threadId, limit, String(after + limit + 1))).filter(
        (message) => message.message_id > after,
      )
      const last = page.at(-1)?.message_id
      // Deleted messages leave gaps, so an empty page is not the end.
      if (last === undefined) continue
      return {
        messages: page.map((message) => this.parseMessage(message)),
        ...(last < newest ? { nextCursor: String(last) } : {}),
      }
    }
    return { messages: [] }
  }

  async fetchChannelMessages(channelId: string, options?: FetchOptions) {
    return this.fetchMessages(channelId, options)
  }

  async fetchChannelInfo(channelId: string) {
    const { chat } = result(await this.client.getChat(this.target(channelId)))
    return {
      id: channelId,
      name: chat.title,
      isDM: this.isDM(channelId),
      memberCount: chat.participants?.count,
      metadata: { chat },
    }
  }

  async fetchThread(threadId: string) {
    const { chat } = result(await this.client.getChat(this.target(threadId)))
    return { id: threadId, channelId: threadId, channelName: chat.title, isDM: this.isDM(threadId), metadata: { chat } }
  }

  async handleWebhook(request: Request, options?: WebhookOptions): Promise<Response> {
    if (request.method !== "POST") return new Response("Method not allowed", { status: 405 })
    const supplied = Buffer.from(request.headers.get("x-inline-bot-api-secret-token") ?? "")
    if (supplied.length !== this.secret.length || !timingSafeEqual(supplied, this.secret)) {
      return new Response("Unauthorized", { status: 401 })
    }
    if (!this.chat) throw new Error("Inline adapter has not been initialized")
    let update: BotUpdate
    try {
      const payload: unknown = await request.json()
      if (!isInlineUpdate(payload)) return new Response("Invalid update", { status: 400 })
      update = payload
    } catch {
      return new Response("Invalid JSON", { status: 400 })
    }
    // Without its own ID the bot cannot tell its messages or mentions apart. A failure here
    // answers the webhook with an error, so Inline delivers the update again.
    if (!this.botUserId) await this.identify(this.chat)
    const work = this.dispatch(update)
    if (options?.waitUntil) options.waitUntil(work)
    else await work
    return new Response("OK")
  }

  private async dispatch(update: BotUpdate): Promise<void> {
    const chat = this.chat!
    if ("message" in update || "edited_message" in update) {
      const raw = "message" in update ? update.message : update.edited_message
      const message = this.parseMessage(raw)
      if (message.author.isMe) return
      message.isMention = message.isMention || update.activation_reason === "mention"
      if ("edited_message" in update) {
        await chat.processMessageUpdated({ adapter: this, threadId: message.threadId, message })
      } else {
        const text = raw.text ?? ""
        const match = /^\/([a-zA-Z0-9_]+)(?:@([a-zA-Z0-9_]+))?(?=\s|$)/.exec(text)
        const recognized =
          update.activation_reason === "command" ||
          raw.entities?.some((entity) => entity.type === "bot_command" && entity.offset === 0)
        if (recognized && match) {
          if (match[2] && match[2].toLowerCase() !== this.userName.toLowerCase()) return
          const key = `inline:${this.botUserId}:command:${message.id}`
          if (!(await chat.getState().setIfNotExists(key, true, 7 * 24 * 60 * 60 * 1000))) return
          const tasks: Promise<unknown>[] = []
          try {
            chat.processSlashCommand(
              {
                adapter: this,
                channelId: message.threadId,
                command: `/${match[1]}`,
                text: text.slice(match[0].length).trimStart(),
                user: message.author,
                raw: update,
              },
              {
                waitUntil: (task) => {
                  tasks.push(task)
                },
              },
            )
            await Promise.all(tasks)
          } catch (error) {
            await chat.getState().delete(key)
            throw error
          }
        } else await chat.processMessage(this, message.threadId, message)
      }
      return
    }
    if (!("message_action" in update) && !("message_reaction" in update)) return
    const event = "message_action" in update ? update.message_action : update.message_reaction
    if (String(event.actor.id) === this.botUserId) return
    // A DM event's human actor is the peer; group events use the conversation ID.
    const threadId = this.encodeThreadId({
      kind: event.chat.type === "user" ? "user" : "chat",
      id: String(event.chat.type === "user" ? event.actor.id : event.chat.chat_id),
    })
    const messageId = this.messageId(threadId, event.message_id)
    const key = `inline:${this.botUserId}:update:${update.update_id}`
    if (!(await chat.getState().setIfNotExists(key, true, 7 * 24 * 60 * 60 * 1000))) return
    try {
      if ("message_action" in update) {
        const action = update.message_action
        // The acknowledgement only clears the button's progress; the press still has to be handled.
        try {
          result(await this.client.answerMessageAction({ interaction_id: action.interaction_id }))
        } catch (error) {
          chat.getLogger(this.name).warn("Could not acknowledge a button press", error)
        }
        await chat.processAction(
          {
            adapter: this,
            threadId,
            messageId,
            user: this.author(event.actor),
            actionId: cardActionId(action.action.action_id),
            value: action.action.callback_data ?? action.action.callback_data_base64,
            raw: update,
          },
          undefined,
        )
      } else if ("message_reaction" in update) {
        const reaction = update.message_reaction
        const old = new Set(reaction.old_reaction.map((item) => item.emoji))
        const next = new Set(reaction.new_reaction.map((item) => item.emoji))
        const tasks: Promise<unknown>[] = []
        for (const [values, previous, added] of [
          [next, old, true],
          [old, next, false],
        ] as const) {
          for (const rawEmoji of values) {
            if (!previous.has(rawEmoji))
              chat.processReaction(
                {
                  adapter: this,
                  threadId,
                  messageId,
                  emoji: defaultEmojiResolver.fromGChat(rawEmoji),
                  rawEmoji,
                  added,
                  user: this.author(event.actor),
                  raw: update,
                },
                {
                  waitUntil: (task) => {
                    tasks.push(task)
                  },
                },
              )
          }
        }
        await Promise.all(tasks)
      }
    } catch (error) {
      await chat.getState().delete(key)
      throw error
    }
  }
}

export function createInlineAdapter(config: InlineAdapterConfig): InlineAdapter {
  return new InlineAdapter(config)
}
