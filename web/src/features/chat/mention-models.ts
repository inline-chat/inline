/**
 * One open chat's mention models, made at the first `@`
 * (`chat-mentions.ts`): the
 * participants model, the `@` suggestions over it, and the check
 * after a send or an edit.
 *
 * Rule 14, as the Mac acts on `MentionedParticipantAddPolicy`:
 *
 * - `autoAdd`: `addChatParticipants` is posted at once, and a toast says who
 *   was added, with Undo (`removeChatParticipant` for each).
 * - `prompt`: the confirmation alert asks ("Add Alan?"); Add posts the
 *   intent, Cancel leaves the thread as it is.
 * - People and user groups go together: one toast, one question.
 * - A refusal or an uncertain outcome is a toast in the session's words
 *   (`actionNotice`), never "failed" for something that may have happened.
 * - Whoever was asked about or added is left out from then on, while the
 *   chat stays open (`settled`): two quick sends do not add or ask twice, and
 *   an Undo or a Cancel holds. After an add that failed, the next mention
 *   tries again.
 * - Until the list of who is in is here, a check waits for it.
 * - Somebody the device does not have yet (a draft from before a reload) is
 *   called what the message calls them.
 * - Without `addParticipants` (an older core or no wiring) both decisions say
 *   only that the person is not in this thread.
 * - The viewer's space membership decides with the thread's creator who may
 *   auto-add (a space owner or admin may, like the creator): while a private
 *   thread in a space has these models, its `spaceMembers` list is
 *   subscribed, as chat info does, and the viewer's member row is passed to
 *   the policy (`mentionAddContext.membership`).
 */

import { memberRowId, rowKey, type ChatRow, type MemberRow, type UserGroupRow } from "@inline/core-protocol"
import type { SpaceID, UserID } from "@inline/ids"
import { computed, effect, untracked } from "@inline/reactive"
import type { ActionNotice, ActionOutcome } from "@inline/view/features"
import { createParticipantsModel, type ParticipantsModel } from "../chat-info/participants-model"
import { mentionAddContext, mentionAddDecision, policyMessageCount, type MentionAddDecision, type Mentioned, type MentionNames } from "../mentions/add-policy"
import { createMentionSuggestions, recentSenders, type MentionSuggestions } from "../mentions/suggest"
import type { ChatMentionsOptions, MentionNotice } from "./chat-mentions"

/** "Ada", "Ada and Alan", "Ada, Alan, and Grace", "Ada, Alan, and 2 others" (the Mac's). */
export const peopleList = (names: readonly string[]): string => {
  if (names.length <= 1) return names[0] ?? "Someone"
  if (names.length === 2) return `${names[0]} and ${names[1]}`
  if (names.length === 3) return `${names[0]}, ${names[1]}, and ${names[2]}`
  return `${names[0]}, ${names[1]}, and ${names.length - 2} others`
}

const isOrAre = (names: readonly string[]) => (names.length === 1 ? "isn't" : "aren't")

/** The notice for a mention of people outside a private thread, when they cannot be added from here. */
export const notInThreadNotice = (names: readonly string[]): { title: string; description: string } => ({
  title: `${peopleList(names)} ${isOrAre(names)} in this thread`,
  description: "They won't see this message.",
})

/** The question for the `prompt` decision (the Mac's), with why it is asked. */
export const addPromptText = (names: readonly string[]): { title: string; description: string; confirmLabel: string } => ({
  title: names.length === 1 ? `Add ${names[0]}?` : `Add ${names.length} mentions?`,
  description: `${peopleList(names)} ${isOrAre(names)} in this thread and won't see your message unless added.`,
  confirmLabel: "Add",
})

/** Said once the server took the add. */
export const addedNotice = (names: readonly string[]): { title: string } => ({
  title: `Added ${peopleList(names)}`,
})

const together = (all: readonly Mentioned[]): Mentioned => ({
  userIds: all.flatMap(({ userIds }) => userIds),
  groupIds: all.flatMap(({ groupIds }) => groupIds),
})

export type ChatMentionModels = {
  readonly participants: ParticipantsModel
  readonly suggestions: MentionSuggestions
  /** A message that mentions these was accepted: the decision, acted on as above. `none` also while it waits for who is in. */
  afterSend(mentioned: Mentioned, names?: MentionNames): MentionAddDecision
  dispose(): void
}

const noticeToast = (notice: ActionNotice): MentionNotice => ({ title: notice.title, description: notice.text, tone: notice.tone })

/** The session ended first: there is nobody to tell. */
const signedOut = (outcome: ActionOutcome): boolean => outcome.status === "rejected" && outcome.reason === "disposed"

export const createChatMentionModels = (options: ChatMentionsOptions): ChatMentionModels => {
  const { client, chatId, viewerId, chat, people } = options
  const participants = createParticipantsModel({ client, chatId, viewerId })
  const scope = { access: participants.access, spaceId: participants.spaceId, recentSenders: recentSenders(chat) }
  const suggestions = people?.suggestions(scope) ?? createMentionSuggestions({ client, viewerId, participants, recentSenders: scope.recentSenders })
  /** Whoever was asked about or added. */
  const settled = { userIds: new Set<UserID>(), groupIds: new Set<string>() }
  /** What the messages called whom they mentioned. */
  const called = { users: new Map<UserID, string>(), groups: new Map<string, string>() }

  // The viewer's member row in the thread's space (owner or admin may auto-add, as the creator may).
  const chatRow = computed(() => client.store.row("chat", chatId).get() as ChatRow | undefined)
  const isPrivateThread = (row: ChatRow | undefined) => row !== undefined && row.peerUserId === undefined && (row.isPublic !== true || row.parentChatId !== undefined)
  const spaceId = computed<SpaceID | undefined>(() => {
    const row = chatRow.get()
    return isPrivateThread(row) && row!.createdBy !== viewerId ? row!.spaceId : undefined
  })
  const membership = computed<MemberRow | undefined>(() => {
    const space = spaceId.get()
    if (space === undefined) return undefined
    const row = client.store.row("member", memberRowId({ spaceId: space }, viewerId)).get()
    return row?.kind === "member" ? row : undefined
  })
  let spaceSub: { space: SpaceID; unsubscribe(): void } | undefined
  const stopSpace = effect(() => {
    const space = spaceId.get()
    untracked(() => {
      if (spaceSub?.space === space) return
      spaceSub?.unsubscribe()
      spaceSub = space === undefined ? undefined : { space, unsubscribe: client.subscribe({ kind: "spaceMembers", spaceId: space }).unsubscribe }
    })
  })

  const groupName = (groupId: string) => (client.store.peekRow(rowKey("userGroup", groupId)) as UserGroupRow | undefined)?.name
  /** One of the account's bots may not be on the device yet. */
  const botName = (userId: UserID) => people?.ownBots.peek().find((bot) => bot.userId === userId)?.name
  const namesOf = ({ userIds, groupIds }: Mentioned) => [
    ...userIds.map((id) => options.nameOf?.(id) ?? botName(id) ?? called.users.get(id) ?? "Someone"),
    ...groupIds.map((id) => groupName(id) ?? called.groups.get(id) ?? "the group"),
  ]
  const settle = ({ userIds, groupIds }: Mentioned) => {
    for (const id of userIds) settled.userIds.add(id)
    for (const id of groupIds) settled.groupIds.add(id)
  }
  const release = ({ userIds, groupIds }: Mentioned) => {
    for (const id of userIds) settled.userIds.delete(id)
    for (const id of groupIds) settled.groupIds.delete(id)
  }

  /**
   * Post the adds, and say how they ended: only the server knows whether
   * somebody can be in the thread, and it answers for each. Also said when
   * the chat was left meanwhile: they are in it all the same.
   */
  const add = (who: Mentioned, withUndo: boolean): void => {
    const post = options.addParticipants
    if (!post) return
    const each = [...who.userIds.map((id) => ({ userIds: [id], groupIds: [] })), ...who.groupIds.map((id) => ({ userIds: [], groupIds: [id] }))]
    // The names are read now: a chat that was left may no longer have them.
    void Promise.all(each.map(async (one) => ({ one, names: namesOf(one), outcome: await post(one).outcome }))).then((ended) => {
      if (ended.some(({ outcome }) => signedOut(outcome))) return
      const added = ended.filter(({ outcome }) => outcome.status === "confirmed")
      const others = ended.filter(({ outcome }) => outcome.status !== "confirmed")
      for (const { one } of others) release(one)
      const outcome = others[0]?.outcome
      if (outcome && outcome.status !== "confirmed") {
        const notice = noticeToast(outcome.notice)
        const some = added.length > 0 && outcome.notice.kind === "refused"
        options.notify(some ? { ...notice, title: `Couldn't add ${peopleList(others.flatMap(({ names }) => names))}` } : notice)
      }
      if (added.length === 0) return
      const undo = withUndo ? options.removeParticipant : undefined
      options.notify({
        ...addedNotice(added.flatMap(({ names }) => names)),
        tone: "neutral",
        ...(undo ? { action: { label: "Undo", onAction: () => removeAll(together(added.map(({ one }) => one)), undo) } } : {}),
      })
    })
  }

  const removeAll = ({ userIds, groupIds }: Mentioned, remove: NonNullable<ChatMentionsOptions["removeParticipant"]>): void => {
    for (const who of [...userIds.map((userId) => ({ userId })), ...groupIds.map((groupId) => ({ groupId }))]) {
      void remove(who).outcome.then((outcome) => {
        if (outcome.status !== "confirmed" && !signedOut(outcome)) options.notify(noticeToast(outcome.notice))
      })
    }
  }

  /** The check, once who is in is known. */
  const check = (mentioned: Mentioned): MentionAddDecision => {
    const row = client.store.peekRow(rowKey("chat", chatId)) as ChatRow | undefined
    if (!row) return { kind: "none" }
    const access = participants.access.peek()
    const decision = mentionAddDecision(
      mentioned,
      mentionAddContext({
        chat: row,
        viewerId,
        messageCount: policyMessageCount({ loaded: chat.rowKeys.peek().length, hasOlder: chat.window.peek().hasOlder }),
        participantIds: access.userIds,
        participantGroupIds: access.groupIds,
        settledIds: settled,
        ...(membership.peek() ? { membership: membership.peek()! } : {}),
      }),
    )
    if (decision.kind === "none") return decision
    options.onAddDecision?.(decision)
    const names = namesOf(decision)
    const ask = options.ask
    if (!options.addParticipants || (decision.kind === "prompt" && !ask)) {
      options.notify(notInThreadNotice(names))
      return decision
    }
    settle(decision)
    if (decision.kind === "autoAdd") add(decision, true)
    else ask!({ ...addPromptText(names), destructive: false, run: () => add(decision, false) })
    return decision
  }

  /** Checks that came before the list of who is in did. */
  let waiting: Mentioned[] = []
  const stopWaiting = effect(() => {
    const status = participants.accessStatus.get()
    if (status !== "ready" && status !== "failed") return
    untracked(() => {
      const ready = waiting
      waiting = []
      // Could not be had: everyone would look like an outsider. Say nothing rather than something wrong.
      // One check for all: a second question would take the place of the first.
      if (status === "ready" && ready.length > 0) check(together(ready))
    })
  })

  return {
    participants,
    suggestions,
    afterSend: (mentioned, names) => {
      for (const [id, name] of names?.users ?? []) called.users.set(id, name)
      for (const [id, name] of names?.groups ?? []) called.groups.set(id, name)
      const status = participants.accessStatus.peek()
      if (status === "ready") return check(mentioned)
      if (status !== "failed") waiting.push(mentioned)
      return { kind: "none" }
    },
    dispose: () => {
      stopWaiting()
      stopSpace()
      spaceSub?.unsubscribe()
      spaceSub = undefined
      suggestions.dispose()
      participants.dispose()
    },
  }
}
