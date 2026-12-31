/**
 * Mentioning someone who cannot read a private thread (`InlineKit/ViewModels/MentionedParticipantAddPolicy.swift`): the chat pane
 * asks this policy when a message is sent or edited, and acts on the decision.
 *
 * - Only a private thread qualifies: not a direct message, not public.
 * - People and groups already in, already asked about or being added, the
 *   sender and invalid IDs are left out.
 * - The rest are added at once (`autoAdd`) when the chat has fewer than 10
 *   messages or is a reply thread, and the sender may also remove
 *   participants (auto-add relies on Undo, which is removal); otherwise the
 *   pane asks (`prompt`).
 *
 * Pure.
 */

import type { ChatRow, Entity, MemberRow } from "@inline/core-protocol"
import type { UserID } from "@inline/ids"

export const AUTO_ADD_MESSAGE_LIMIT = 10

/** People and user groups. */
export type Mentioned = { readonly userIds: readonly UserID[]; readonly groupIds: readonly string[] }

export type MentionAddDecision = { readonly kind: "none" } | ({ readonly kind: "autoAdd" | "prompt" } & Mentioned)

export type MentionAddContext = {
  /** A thread (any chat that is not a direct message). */
  readonly isThread: boolean
  /** Everyone in its space can read it. */
  readonly isPublic: boolean
  /** A group can be in the chat: it is private, and in a space. */
  readonly takesGroups: boolean
  /** A reply thread: a chat under a message (`parentMessageId`). */
  readonly isReplyThread: boolean
  readonly viewerId: UserID | undefined
  /** Messages in the chat (see `policyMessageCount`). */
  readonly messageCount: number
  /** Who can already read the chat (the participants model's `access.userIds`). */
  readonly participantIds: ReadonlySet<UserID>
  /** The groups that are in it (the same model's `access.groupIds`). */
  readonly participantGroupIds: ReadonlySet<string>
  /** People and groups this was already decided for: asked about, or added. */
  readonly settledIds?: { readonly userIds: ReadonlySet<UserID>; readonly groupIds: ReadonlySet<string> }
  /** The sender may remove participants (`canRemoveParticipants`). Default true. */
  readonly canRemoveParticipants?: boolean
}

const positive = (id: string): boolean => /^[1-9][0-9]*$/.test(id)

const compareIds = (a: string, b: string): number => (a.length !== b.length ? a.length - b.length : a < b ? -1 : a > b ? 1 : 0)

/** Each once, by ID, without those left out. */
const outside = <ID extends string>(ids: readonly ID[], inside: ReadonlySet<ID>, settled: ReadonlySet<ID> | undefined): ID[] =>
  [...new Set(ids)].filter((id) => positive(id) && !inside.has(id) && !settled?.has(id)).sort(compareIds)

export const mentionAddDecision = (
  mentioned: Mentioned,
  context: MentionAddContext,
  autoAddMessageLimit: number = AUTO_ADD_MESSAGE_LIMIT,
): MentionAddDecision => {
  if (!context.isThread || context.isPublic || context.viewerId === undefined) return { kind: "none" }
  const { settledIds: settled } = context
  const userIds = outside(mentioned.userIds, context.participantIds, settled?.userIds).filter((id) => id !== context.viewerId)
  const groupIds = context.takesGroups ? outside(mentioned.groupIds, context.participantGroupIds, settled?.groupIds) : []
  if (userIds.length + groupIds.length === 0) return { kind: "none" }
  const atOnce = (context.canRemoveParticipants ?? true) && (context.isReplyThread || context.messageCount < autoAddMessageLimit)
  return { kind: atOnce ? "autoAdd" : "prompt", userIds, groupIds }
}

/** Whom a message mentions. Not a bot's agent, as on the Mac. */
export const mentionedIn = (entities: readonly Entity[] | undefined): Mentioned => {
  const userIds: UserID[] = []
  const groupIds: string[] = []
  for (const entity of entities ?? []) {
    if (entity.type === "mention" && entity.userId !== undefined && entity.agentId === undefined) userIds.push(entity.userId)
    else if (entity.type === "groupMention" && entity.groupId !== undefined) groupIds.push(entity.groupId)
  }
  return { userIds, groupIds }
}

/** What a message calls whom it mentions, without the `@`: for somebody the device does not have yet. */
export type MentionNames = { readonly users: ReadonlyMap<UserID, string>; readonly groups: ReadonlyMap<string, string> }

export const mentionNames = (text: string, entities: readonly Entity[] | undefined): MentionNames => {
  const users = new Map<UserID, string>()
  const groups = new Map<string, string>()
  for (const entity of entities ?? []) {
    const name = text.slice(entity.offset, entity.offset + entity.length).trim().replace(/^@+/, "")
    if (!name) continue
    if (entity.type === "mention" && entity.userId !== undefined) users.set(entity.userId, name)
    else if (entity.type === "groupMention" && entity.groupId !== undefined) groups.set(entity.groupId, name)
  }
  return { users, groups }
}

/** Whom an edit mentions that the message did not mention before. */
export const mentionedByEdit = (entities: readonly Entity[] | undefined, before: readonly Entity[] | undefined): Mentioned => {
  const now = mentionedIn(entities)
  const old = mentionedIn(before)
  return {
    userIds: now.userIds.filter((id) => !old.userIds.includes(id)),
    groupIds: now.groupIds.filter((id) => !old.groupIds.includes(id)),
  }
}

/**
 * The message count to judge by, from the chat's loaded window. The Mac
 * counts the chat's messages on the device; the web knows only its window,
 * so a window that has older messages counts as at least the limit, which
 * asks rather than adds.
 */
export const policyMessageCount = (window: { readonly loaded: number; readonly hasOlder: boolean }): number =>
  window.hasOlder ? Math.max(window.loaded, AUTO_ADD_MESSAGE_LIMIT) : window.loaded

/**
 * Whether the viewer may remove participants (`ChatParticipantPolicy.canRemove`):
 * the thread's creator, or an owner or admin of its space.
 */
export const canRemoveParticipants = (input: {
  readonly chat: ChatRow | undefined
  readonly viewerId: UserID | undefined
  /** The viewer's membership of the chat's space, when known. */
  readonly membership?: MemberRow
}): boolean => {
  const { chat, viewerId, membership } = input
  if (!chat || chat.peerUserId !== undefined || viewerId === undefined) return false
  if (chat.createdBy === viewerId) return true
  if (chat.spaceId === undefined || membership?.spaceId !== chat.spaceId || membership.userId !== viewerId) return false
  return membership.role === "owner" || membership.role === "admin"
}

/** The policy context for a chat row, given what the pane knows. */
export const mentionAddContext = (input: {
  readonly chat: ChatRow
  readonly viewerId: UserID | undefined
  readonly messageCount: number
  readonly participantIds: ReadonlySet<UserID>
  readonly participantGroupIds: ReadonlySet<string>
  readonly settledIds?: MentionAddContext["settledIds"]
  readonly membership?: MemberRow
}): MentionAddContext => ({
  isThread: input.chat.peerUserId === undefined,
  // A thread under a public one can say it is public too, and somebody outside still has to be let in (as on the Mac).
  isPublic: input.chat.isPublic === true && input.chat.parentChatId === undefined,
  // The server takes no group in a thread that says it is public.
  takesGroups: input.chat.isPublic !== true && input.chat.spaceId !== undefined,
  isReplyThread: input.chat.parentMessageId !== undefined,
  viewerId: input.viewerId,
  messageCount: input.messageCount,
  participantIds: input.participantIds,
  participantGroupIds: input.participantGroupIds,
  ...(input.settledIds ? { settledIds: input.settledIds } : {}),
  canRemoveParticipants: canRemoveParticipants({ chat: input.chat, viewerId: input.viewerId, ...(input.membership ? { membership: input.membership } : {}) }),
})
