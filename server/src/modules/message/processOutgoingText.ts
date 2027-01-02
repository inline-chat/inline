import { MessageEntities, MessageEntity_Type, type Block, type BlockContent, type MessageEntity } from "@inline-chat/protocol/core"
import { db } from "@in/server/db"
import { botAgents, lower, userNotDeleted, users } from "@in/server/db/schema"
import { getMentionedUserIds } from "@in/server/modules/message/helpers"
import { processMessageText } from "@in/server/modules/message/processText"
import { and, inArray } from "drizzle-orm"
import { parseBlockContentResult, projectLiteralBlockContent, validateBlockContent, type BlockContentFallbackReason, type BlockContentWarning, type BlockImageSource } from "@in/server/modules/message/blockContent"
import { attachMarkdownWidget, extractMarkdownWidget, MessageWidgetError } from "@in/server/modules/message/messageWidgets"
import { RealtimeRpcError } from "@in/server/realtime/errors"
import {
  normalizeMarkdownInput,
  mathOutputRanges,
  parseMarkdownWithSourceMap,
} from "@in/server/modules/message/parseMarkdown"
import { validateOutgoingMessageText } from "@in/server/modules/message/messageTextLimits"
import { Log } from "@in/server/utils/log"

const log = new Log("message.processOutgoingText")

type ProcessOutgoingTextInput = {
  text: string
  entities: MessageEntities | undefined
  parseMarkdown?: boolean
  /** Bot senders only: turn an AFM `<iframe>` preview in the Markdown into a widget block. */
  allowWidgets?: boolean
}

type ProcessOutgoingTextOutput = {
  text: string
  entities: MessageEntities | undefined
  /** Who the sender mentioned with a link; `entities` also has plain "@name" text that matches someone. */
  linkedMentionUserIds: number[]
  blockContent?: BlockContent
  blockImageSources?: BlockImageSource[]
  /** Internal diagnostic only; not persisted, logged with text, or sent over the wire. */
  blockContentFallbackReason?: BlockContentFallbackReason
  blockContentWarnings?: BlockContentWarning[]
}

type MentionCandidate = {
  offset: number
  length: number
  username: string
}

type BotCommandCandidate = {
  offset: number
  length: number
}

type InlineMentionLink = {
  entity: MessageEntity
  userId?: number
  username?: string
  agentId?: number
}

type InlineThreadLinkTarget =
  | {
      kind: "chat"
      chatId: number
    }
  | {
      kind: "title"
      spaceId: number | null
      title: string
    }

const normalizeDisplayMathEntities = (
  entities: MessageEntities | undefined,
  blockContent: BlockContent | undefined,
): MessageEntities | undefined => {
  if (!entities) return undefined
  const display = new Set<string>()
  let visited = 0
  const visit = (blocks: BlockContent["blocks"], depth: number): void => {
    if (depth > 16) return
    for (const block of blocks) {
      if (++visited > 2_048) return
      switch (block.kind.oneofKind) {
        case "math":
          display.add(`${block.kind.math.offset}:${block.kind.math.length}`)
          break
        case "list":
          for (const item of block.kind.list.items) visit(item.children, depth + 1)
          break
        case "quote":
          visit(block.kind.quote.children, depth + 1)
          break
        case "disclosure":
          visit(block.kind.disclosure.children, depth + 1)
          break
      }
    }
  }
  if (blockContent) visit(blockContent.blocks, 0)
  return {
    entities: entities.entities.map((entity) => {
      if (entity.type !== MessageEntity_Type.MATH) return entity
      const isDisplay = display.has(`${entity.offset}:${entity.length}`)
      if (isDisplay) return { ...entity, entity: { oneofKind: "math", math: { display: true } } }
      return entity.entity.oneofKind === "math" ? { ...entity, entity: { oneofKind: undefined } } : entity
    }),
  }
}

const isMentionChar = (char: string): boolean => {
  const code = char.charCodeAt(0)
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95
  )
}

const isBotCommandBoundary = (char: string | undefined): boolean => {
  return char === undefined || /\s/.test(char)
}

const extractBotCommandCandidates = (text: string): BotCommandCandidate[] => {
  const candidates: BotCommandCandidate[] = []

  for (let i = 0; i < text.length; i++) {
    if (text[i] !== "/") {
      continue
    }

    if (!isBotCommandBoundary(text[i - 1])) {
      continue
    }

    let end = i + 1
    while (end < text.length && isMentionChar(text[end]!)) {
      end += 1
    }

    const commandLength = end - i - 1
    if (commandLength < 1 || commandLength > 32) {
      continue
    }

    if (text[end] === "@") {
      const suffixStart = end
      end += 1

      while (end < text.length && isMentionChar(text[end]!)) {
        end += 1
      }

      if (end === suffixStart + 1) {
        end = suffixStart
      }
    }

    if (text[end] === "/") {
      continue
    }

    candidates.push({
      offset: i,
      length: end - i,
    })

    i = end - 1
  }

  return candidates
}

/**
 * The "@name" in "https://site.com/@name" or "site.com/@name" is part of an address, not a person.
 * Anything outside plain ASCII ends an address, as in "https://x.com/1、@sam".
 */
const isInsideAddress = (text: string, at: number): boolean => {
  const before = text.slice(Math.max(0, at - 256), at).split(/[^!-~]|[,;()<>"']/).at(-1)!
  return /:\/\/|[a-z0-9]\.[a-z]{2,}\//i.test(before)
}

const extractMentionCandidates = (text: string): MentionCandidate[] => {
  const candidates: MentionCandidate[] = []

  for (let i = 0; i < text.length; i++) {
    if (text[i] !== "@") {
      continue
    }

    if (i > 0 && isMentionChar(text[i - 1]!)) {
      continue
    }

    let end = i + 1
    while (end < text.length && isMentionChar(text[end]!)) {
      end += 1
    }

    const username = text.slice(i + 1, end)
    if (username.length < 2 || isInsideAddress(text, i)) {
      continue
    }

    candidates.push({
      offset: i,
      length: end - i,
      username,
    })

    i = end - 1
  }

  return candidates
}

const getClientEntityRanges = (
  entities: MessageEntities | undefined,
): Array<{ start: number; end: number }> => {
  if (!entities || entities.entities.length === 0) {
    return []
  }

  return entities.entities
    .filter((entity): entity is MessageEntity => entity !== undefined)
    .map((entity) => {
      const start = Number(entity.offset)
      const end = Number(entity.offset + entity.length)
      return { start, end }
    })
}

const isRangeOverlappingClientEntity = (
  range: { start: number; end: number },
  clientEntityRanges: Array<{ start: number; end: number }>,
): boolean => {
  return clientEntityRanges.some((clientRange) => {
    return range.start < clientRange.end && clientRange.start < range.end
  })
}

const sortEntities = (entities: MessageEntity[]): MessageEntity[] => {
  entities.sort((a, b) => {
    if (a.offset === b.offset) {
      if (a.length === b.length) {
        return 0
      }
      return a.length < b.length ? -1 : 1
    }
    return a.offset < b.offset ? -1 : 1
  })

  return entities
}

const parsePositiveSafeInt = (value: string | null): number | null => {
  if (!value || !/^\d+$/.test(value)) {
    return null
  }

  const id = Number(value)
  if (!Number.isSafeInteger(id) || id <= 0) {
    return null
  }

  return id
}

const parseNonNegativeSafeInt = (value: string | null): number | null => {
  if (!value || !/^\d+$/.test(value)) {
    return null
  }

  const id = Number(value)
  if (!Number.isSafeInteger(id) || id < 0) {
    return null
  }

  return id
}

const normalizeUsername = (value: string | null): string | null => {
  const username = value?.trim().replace(/^@/, "").toLowerCase()
  if (!username || username.length < 2 || !/^[a-z0-9_]+$/.test(username)) {
    return null
  }

  return username
}

const parseInlineUserLink = (rawUrl: string): { userId?: number; username?: string; agentId?: number } | null => {
  let url: URL
  try {
    url = new URL(rawUrl)
  } catch {
    return null
  }

  if (
    !["inline:", "in:"].includes(url.protocol.toLowerCase()) ||
    url.hostname.toLowerCase() !== "user"
  ) {
    return null
  }

  const queryUserId = parsePositiveSafeInt(url.searchParams.get("id") ?? url.searchParams.get("user_id"))
  const pathUserId = parsePositiveSafeInt(url.pathname.replace(/^\/+/, ""))
  const username = normalizeUsername(url.searchParams.get("username"))
  const agentId = parsePositiveSafeInt(url.searchParams.get("agent_id"))

  if (queryUserId) {
    return { userId: queryUserId, ...(agentId ? { agentId } : {}) }
  }
  if (pathUserId) {
    return { userId: pathUserId, ...(agentId ? { agentId } : {}) }
  }
  if (username) {
    return { username }
  }

  return null
}

const trimTitle = (value: string | null | undefined): string | null => {
  const title = value?.trim()
  return title ? title : null
}

const parseInlineThreadLink = (rawUrl: string, visibleText: string): InlineThreadLinkTarget | null => {
  let url: URL
  try {
    url = new URL(rawUrl)
  } catch {
    return null
  }

  if (!["inline:", "in:"].includes(url.protocol.toLowerCase())) {
    return null
  }

  const host = url.hostname.toLowerCase()
  if (host !== "chat" && host !== "thread") {
    return null
  }

  // A thread entity cannot retain a message destination. Keep those links intact.
  if (url.searchParams.has("message_id") || url.searchParams.has("messageId") || url.hash) return null
  const path = url.pathname.replace(/^\/+|\/+$/g, "")
  if (path && !/^\d+$/.test(path)) return null

  const queryChatId = parsePositiveSafeInt(url.searchParams.get("id") ?? url.searchParams.get("chat_id"))
  const pathChatId = parsePositiveSafeInt(url.pathname.replace(/^\/+/, ""))
  const chatId = queryChatId ?? pathChatId
  if (chatId) {
    return { kind: "chat", chatId }
  }

  if (host !== "thread") {
    return null
  }

  const spaceId = parseNonNegativeSafeInt(url.searchParams.get("space_id"))
  const title = trimTitle(url.searchParams.get("title")) ?? trimTitle(visibleText)
  if (spaceId === null && url.searchParams.has("space_id")) {
    return null
  }

  if (!title) {
    return null
  }

  return { kind: "title", spaceId: spaceId && spaceId > 0 ? spaceId : null, title }
}

const entityText = (text: string, entity: MessageEntity): string => {
  const start = Number(entity.offset)
  const length = Number(entity.length)
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(length) ||
    start < 0 ||
    length <= 0 ||
    start + length > text.length
  ) {
    return ""
  }

  return text.slice(start, start + length)
}

const isEntityWhitespace = (char: string | undefined): boolean => {
  return char !== undefined && /\s/u.test(char)
}

const trimMentionEntity = (text: string, entity: MessageEntity): MessageEntity | null => {
  const start = Number(entity.offset)
  const length = Number(entity.length)
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(length) ||
    start < 0 ||
    length <= 0 ||
    start + length > text.length
  ) {
    return entity
  }

  let nextStart = start
  let nextEnd = start + length
  while (nextStart < nextEnd && isEntityWhitespace(text[nextStart])) {
    nextStart += 1
  }
  while (nextEnd > nextStart && isEntityWhitespace(text[nextEnd - 1])) {
    nextEnd -= 1
  }

  if (nextStart === nextEnd) {
    return null
  }
  if (nextStart === start && nextEnd === start + length) {
    return entity
  }

  return {
    ...entity,
    offset: BigInt(nextStart),
    length: BigInt(nextEnd - nextStart),
  }
}

const normalizeMentionRanges = (text: string, entities: MessageEntities | undefined): MessageEntities | undefined => {
  if (!entities || entities.entities.length === 0) {
    return entities
  }

  let changed = false
  const normalized: MessageEntity[] = []
  for (const entity of entities.entities) {
    if (!entity) {
      changed = true
      continue
    }

    if (entity.type !== MessageEntity_Type.MENTION) {
      normalized.push(entity)
      continue
    }

    const next = trimMentionEntity(text, entity)
    if (!next) {
      changed = true
      continue
    }

    if (next !== entity) {
      changed = true
    }
    normalized.push(next)
  }

  if (!changed) {
    return entities
  }

  return normalized.length > 0 ? { entities: sortEntities(normalized) } : undefined
}

const resolveInlineMentionLinks = async (
  entities: MessageEntities | undefined,
): Promise<MessageEntities | undefined> => {
  if (!entities || entities.entities.length === 0) {
    return entities
  }

  const links: InlineMentionLink[] = []
  for (const entity of entities.entities) {
    if (
      entity?.type !== MessageEntity_Type.TEXT_URL ||
      entity.entity.oneofKind !== "textUrl" ||
      !entity.entity.textUrl.url
    ) {
      continue
    }

    const parsed = parseInlineUserLink(entity.entity.textUrl.url)
    if (!parsed) {
      continue
    }

    links.push({
      entity,
      ...(parsed.userId ? { userId: parsed.userId } : {}),
      ...(parsed.username ? { username: parsed.username } : {}),
      ...(parsed.agentId ? { agentId: parsed.agentId } : {}),
    })
  }

  if (links.length === 0) {
    return entities
  }

  const ids = [...new Set(links.map((link) => link.userId).filter((id): id is number => id !== undefined))]
  const usernames = [
    ...new Set(links.map((link) => link.username).filter((username): username is string => username !== undefined)),
  ]
  const usersById = new Map<number, number>()
  const usersByUsername = new Map<string, number>()

  if (ids.length > 0) {
    const rows = await db
      .select({
        id: users.id,
        username: users.username,
      })
      .from(users)
      .where(and(inArray(users.id, ids), userNotDeleted()))

    for (const user of rows) {
      usersById.set(user.id, user.id)
      if (user.username) {
        usersByUsername.set(user.username.toLowerCase(), user.id)
      }
    }
  }

  if (usernames.length > 0) {
    const rows = await db
      .select({
        id: users.id,
        username: users.username,
      })
      .from(users)
      .where(and(inArray(lower(users.username), usernames), userNotDeleted()))

    for (const user of rows) {
      usersById.set(user.id, user.id)
      if (user.username) {
        usersByUsername.set(user.username.toLowerCase(), user.id)
      }
    }
  }

  let changed = false
  const resolvedEntities = entities.entities.map((entity) => {
    const link = links.find((candidate) => candidate.entity === entity)
    if (!link) {
      return entity
    }

    let userId: number | undefined
    if (link.userId) {
      userId = usersById.get(link.userId)
    } else if (link.username) {
      userId = usersByUsername.get(link.username)
    }
    if (!userId) {
      return entity
    }

    changed = true
    return {
      ...entity,
      type: MessageEntity_Type.MENTION,
      entity: {
        oneofKind: "mention" as const,
        mention: {
          userId: BigInt(userId),
          ...(link.agentId ? { agentId: BigInt(link.agentId) } : {}),
        },
      },
    }
  })

  if (!changed) {
    return entities
  }

  return {
    entities: resolvedEntities,
  }
}

const validateAgentMentions = async (
  entities: MessageEntities | undefined,
): Promise<MessageEntities | undefined> => {
  const agentIds = [...new Set((entities?.entities ?? []).flatMap((entity) =>
    entity.entity.oneofKind === "mention" && entity.entity.mention.agentId !== undefined
      ? [Number(entity.entity.mention.agentId)]
      : [],
  ))]
  if (agentIds.length === 0 || !entities) return entities

  const rows = await db
    .select({ id: botAgents.id, botUserId: botAgents.botUserId })
    .from(botAgents)
    .where(inArray(botAgents.id, agentIds))
  const agentBotById = new Map(rows.map((row) => [row.id, row.botUserId]))

  return {
    entities: entities.entities.map((entity) => {
      if (entity.entity.oneofKind !== "mention" || entity.entity.mention.agentId === undefined) {
        return entity
      }
      const mention = entity.entity.mention
      if (agentBotById.get(Number(mention.agentId)) === Number(mention.userId)) return entity
      return {
        ...entity,
        entity: {
          oneofKind: "mention" as const,
          mention: { userId: mention.userId },
        },
      }
    }),
  }
}

const resolveInlineThreadLinks = (
  text: string,
  entities: MessageEntities | undefined,
): MessageEntities | undefined => {
  if (!entities || entities.entities.length === 0) {
    return entities
  }

  let changed = false
  const resolvedEntities = entities.entities.map((entity) => {
    const visibleText = entityText(text, entity)
    const url = entity.type === MessageEntity_Type.URL ? visibleText
      : entity.type === MessageEntity_Type.TEXT_URL && entity.entity.oneofKind === "textUrl"
        ? entity.entity.textUrl.url : undefined
    if (!url) return entity

    const target = parseInlineThreadLink(url, entity.type === MessageEntity_Type.URL ? "" : visibleText)
    if (!target) {
      return entity
    }

    changed = true
    if (target.kind === "chat") {
      return {
        ...entity,
        type: MessageEntity_Type.THREAD,
        entity: {
          oneofKind: "thread" as const,
          thread: {
            chatId: BigInt(target.chatId),
          },
        },
      }
    }

    return {
      ...entity,
      type: MessageEntity_Type.THREAD_TITLE,
      entity: {
        oneofKind: "threadTitle" as const,
        threadTitle: {
          spaceId: BigInt(target.spaceId ?? 0),
          title: target.title,
        },
      },
    }
  })

  if (!changed) {
    return entities
  }

  return {
    entities: resolvedEntities,
  }
}

const parseMissingBotCommandEntities = ({
  text,
  entities,
  protectedRanges = [],
}: {
  text: string | undefined
  entities: MessageEntities | undefined
  protectedRanges?: Array<{ start: number; end: number }>
}): MessageEntities | undefined => {
  if (!text || !text.includes("/")) {
    return entities
  }

  const commandCandidates = extractBotCommandCandidates(text)
  if (commandCandidates.length === 0) {
    return entities
  }

  const clientEntityRanges = [...getClientEntityRanges(entities), ...protectedRanges]
  const parsedCommandEntities = commandCandidates
    .filter((candidate) => {
      return !isRangeOverlappingClientEntity(
        { start: candidate.offset, end: candidate.offset + candidate.length },
        clientEntityRanges,
      )
    })
    .map<MessageEntity>((candidate) => ({
      type: MessageEntity_Type.BOT_COMMAND,
      offset: BigInt(candidate.offset),
      length: BigInt(candidate.length),
      entity: { oneofKind: undefined },
    }))

  if (parsedCommandEntities.length === 0) {
    return entities
  }

  const existingEntities = (entities?.entities ?? []).filter((entity): entity is MessageEntity => entity !== undefined)
  return {
    entities: sortEntities([...existingEntities, ...parsedCommandEntities]),
  }
}

const parseMissingMentionEntitiesByUsername = async ({
  text,
  entities,
  protectedRanges = [],
}: {
  text: string | undefined
  entities: MessageEntities | undefined
  protectedRanges?: Array<{ start: number; end: number }>
}): Promise<MessageEntities | undefined> => {
  if (!text || !text.includes("@")) {
    return entities
  }

  const mentionCandidates = extractMentionCandidates(text)
  if (mentionCandidates.length === 0) {
    return entities
  }

  const clientEntityRanges = [...getClientEntityRanges(entities), ...protectedRanges]
  const unresolvedMentionCandidates = mentionCandidates.filter((candidate) => {
    return !isRangeOverlappingClientEntity(
      { start: candidate.offset, end: candidate.offset + candidate.length },
      clientEntityRanges,
    )
  })

  if (unresolvedMentionCandidates.length === 0) {
    return entities
  }

  const normalizedUsernames = [...new Set(unresolvedMentionCandidates.map((candidate) => candidate.username.toLowerCase()))]
  if (normalizedUsernames.length === 0) {
    return entities
  }

  const matchedUsers = await db
    .select({
      id: users.id,
      username: users.username,
    })
    .from(users)
    .where(and(inArray(lower(users.username), normalizedUsernames), userNotDeleted()))

  if (matchedUsers.length === 0) {
    return entities
  }

  const userIdByUsername = new Map<string, number>()
  for (const matchedUser of matchedUsers) {
    if (!matchedUser.username) {
      continue
    }
    userIdByUsername.set(matchedUser.username.toLowerCase(), matchedUser.id)
  }

  const parsedMentionEntities: MessageEntity[] = []
  for (const candidate of unresolvedMentionCandidates) {
    const userId = userIdByUsername.get(candidate.username.toLowerCase())
    if (!userId) {
      continue
    }

    parsedMentionEntities.push({
      type: MessageEntity_Type.MENTION,
      offset: BigInt(candidate.offset),
      length: BigInt(candidate.length),
      entity: {
        oneofKind: "mention",
        mention: {
          userId: BigInt(userId),
        },
      },
    })
  }

  if (parsedMentionEntities.length === 0) {
    return entities
  }

  const existingEntities = (entities?.entities ?? []).filter((entity): entity is MessageEntity => entity !== undefined)

  return {
    entities: sortEntities([...existingEntities, ...parsedMentionEntities]),
  }
}

/** A thread link alone in its paragraph (or alone in a plain message) becomes a thread card.
 * The link's text and THREAD entity stay where they were, so the card's fallback is the
 * working link older clients already draw. */
export const embedLoneThreadLinks = (
  text: string,
  entities: MessageEntities | undefined,
  content: BlockContent | undefined,
): BlockContent | undefined => {
  const threads = (entities?.entities ?? []).filter(
    (entity) => entity.type === MessageEntity_Type.THREAD && entity.entity.oneofKind === "thread",
  )
  if (threads.length === 0) return content
  const loneThread = (offset: number, length: number): MessageEntity | undefined => {
    let start = offset
    let end = offset + length
    while (start < end && /\s/.test(text[start]!)) start += 1
    while (end > start && /\s/.test(text[end - 1]!)) end -= 1
    return threads.find((entity) => Number(entity.offset) === start && Number(entity.offset + entity.length) === end)
  }
  const embed = (entity: MessageEntity, isRtl: boolean | undefined): Block | undefined => {
    if (entity.entity.oneofKind !== "thread") return undefined
    return {
      kind: {
        oneofKind: "embed",
        embed: {
          text: { offset: entity.offset, length: entity.length, isRtl },
          target: { oneofKind: "thread", thread: { chatId: entity.entity.thread.chatId } },
        },
      },
    }
  }
  if (!content) {
    const entity = loneThread(0, text.length)
    const block = entity ? embed(entity, undefined) : undefined
    return block ? { blocks: [block] } : undefined
  }
  let changed = false
  const blocks = content.blocks.map((block) => {
    if (block.kind.oneofKind !== "paragraph") return block
    const paragraph = block.kind.paragraph
    const entity = loneThread(Number(paragraph.offset), Number(paragraph.length))
    const replacement = entity ? embed(entity, paragraph.isRtl) : undefined
    if (!replacement) return block
    changed = true
    return replacement
  })
  return changed ? { ...content, blocks } : content
}

export const processOutgoingText = async (
  input: ProcessOutgoingTextInput,
): Promise<ProcessOutgoingTextOutput> => {
  validateOutgoingMessageText(input.text)
  let text = input.text
  let entities = input.entities
  const sourceMarkdown = input.parseMarkdown ? normalizeMarkdownInput(input.text) : input.text
  let widget: ReturnType<typeof extractMarkdownWidget>
  try {
    widget = input.parseMarkdown && input.allowWidgets ? extractMarkdownWidget(sourceMarkdown) : undefined
  } catch (error) {
    if (!(error instanceof MessageWidgetError)) throw error
    log.warn("rejected a malformed widget", { reason: error.message })
    throw RealtimeRpcError.BadRequestWithReason(error.message)
  }
  // The widget's HTML lives in its block; the text keeps only its title.
  const markdown = widget?.markdown ?? sourceMarkdown
  const parsedMarkdown = input.parseMarkdown ? parseMarkdownWithSourceMap(markdown) : undefined
  const blockResult = parsedMarkdown ? parseBlockContentResult(markdown, parsedMarkdown) : undefined
  const parsedBlocks = blockResult?.kind === "parsed"
    ? blockResult.value
    : !parsedMarkdown ? projectLiteralBlockContent(input.text, input.entities) : undefined
  if (widget && parsedMarkdown) {
    const start = parsedMarkdown.sourceToOutput[widget.titleStart]
    const end = parsedMarkdown.sourceToOutput[widget.titleEnd]
    const content = parsedBlocks?.blockContent
    if (start === undefined || end === undefined || !content || !attachMarkdownWidget(content, start, end, widget.widget)) {
      log.warn("could not place a widget in the parsed message", { fallback: blockResult?.kind === "fallback" ? blockResult.reason : undefined })
      throw RealtimeRpcError.BadRequestWithReason("The widget's <iframe> must be its own block: put blank lines around it")
    }
    try {
      validateBlockContent(parsedMarkdown.text, content)
    } catch (error) {
      const reason = error instanceof Error ? error.message : "Invalid widget"
      log.warn("rejected an invalid widget", { reason })
      throw RealtimeRpcError.BadRequestWithReason(reason)
    }
  }
  if (blockResult?.kind === "fallback" && blockResult.reason !== "empty") {
    log.warn("rich content projection fell back to flat text", { reason: blockResult.reason })
  } else if (parsedBlocks?.warnings?.length) {
    log.warn("rich content projection used a bounded fallback", { warnings: parsedBlocks.warnings })
  }

  if (parsedMarkdown) {
    const processed = processMessageText({
      text: markdown,
      entities: input.entities,
      parsedMarkdown,
    })
    text = processed.text
    entities = processed.entities
  }

  entities = normalizeDisplayMathEntities(entities, parsedBlocks?.blockContent)

  entities = await resolveInlineMentionLinks(entities)
  entities = await validateAgentMentions(entities)
  entities = normalizeMentionRanges(text, entities)
  entities = resolveInlineThreadLinks(text, entities)
  const linkedMentionUserIds = getMentionedUserIds(entities)
  const protectedRanges = parsedMarkdown ? mathOutputRanges(parsedMarkdown) : []
  entities = parseMissingBotCommandEntities({
    text,
    entities,
    protectedRanges,
  })
  entities = await parseMissingMentionEntitiesByUsername({
    text,
    entities,
    protectedRanges,
  })

  const blockContent = embedLoneThreadLinks(text, entities, parsedBlocks?.blockContent)

  return {
    text,
    entities,
    linkedMentionUserIds,
    blockContent,
    blockImageSources: parsedBlocks?.imageSources,
    blockContentFallbackReason: blockResult?.kind === "fallback" ? blockResult.reason : undefined,
    blockContentWarnings: parsedBlocks?.warnings,
  }
}
