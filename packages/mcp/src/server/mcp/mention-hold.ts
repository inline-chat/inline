import { linkedUserIds } from "../inline/mention-links"
import type { InlineApi, InlineMentionOutsider, InlineMentionOutsiders, InlineSentMessage } from "../inline/inline-api"

/** Nothing was sent: someone mentioned can't see the thread, and the user hasn't agreed to add them. */
export class MentionHeldError extends Error {}

export type SentText = { text: string | undefined; sent: InlineSentMessage }

const label = (text: string): string => {
  const clean = text.replace(/\s+/g, " ").trim()
  return clean.length > 80 ? `${clean.slice(0, 79)}…` : clean
}
const list = (items: string[]): string => items.length < 2 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`
const names = (people: InlineMentionOutsider[]): string => list(people.map((person) => label(person.name)))
const nameOnly = (userId: bigint): string => `user ${userId}`
const namesWithIds = (people: InlineMentionOutsider[]): string =>
  list(people.map(({ name, userId }) => name === nameOnly(userId) ? name : `${label(name)} (${nameOnly(userId)})`))

function holdText({ title, spaceName, people }: InlineMentionOutsiders, addMentionedUsers: boolean): string {
  const thread = title == null ? "this thread" : `“${label(title)}”`
  const refused = people.filter((person) => !person.addable)
  const addable = people.filter((person) => person.addable)
  const text = [`Nothing was sent. ${namesWithIds(addMentionedUsers ? refused : people)} can't see ${thread}, so the message wouldn't reach them.`]
  if (refused.length > 0) {
    const space = spaceName ? label(spaceName) : "the thread's space"
    text.push(`${names(refused)} can't be added, because only people in ${space} can join this thread. Tell the user, and offer to ask them somewhere else, such as a direct message or a new thread outside ${space}.`)
  }
  if (addable.length > 0 && !addMentionedUsers) {
    const who = names(addable)
    const where = title == null ? "this thread" : label(title)
    text.push(
      `Ask the user: “${who} ${addable.length > 1 ? "aren't" : "isn't"} in ${where}. Add them and send? They'll see everything in it.”`,
      `Once the user agrees, or if they already told you to add ${who}, send again with addMentionedUsers: true${refused.length > 0 ? ` and without the mention link for ${names(refused)}` : ""}. If you can't set that, ask the user to add ${who} in Inline first.`,
    )
  }
  text.push("To send without adding someone, write their name without the mention link.")
  return text.join(" ")
}

/**
 * Checks, before anything is sent, that every linked person can see the thread
 * or will be added to it. Returns what to say about them for the messages that
 * were sent: a batch can fail halfway, and then nobody tried to add the rest.
 */
export async function holdUnseenMentions(params: {
  inline: InlineApi
  target: { chatId?: bigint; userId?: bigint }
  texts: Array<string | undefined>
  addMentionedUsers: boolean
  selfUserId: bigint
  withNames: boolean
}): Promise<(sent: SentText[]) => string | undefined> {
  const { addMentionedUsers } = params
  const { chatId } = params.target
  const linked = new Map<string | undefined, bigint[]>()
  for (const text of params.texts) {
    if (!text || linked.has(text)) continue
    linked.set(text, linkedUserIds(text).filter((id) => id !== params.selfUserId))
    // A batch can hold a hundred long texts; other requests get their turn in between.
    await new Promise((resolve) => setImmediate(resolve))
  }
  const userIds = [...new Set([...linked.values()].flat())]
  const outsiders: InlineMentionOutsiders = chatId == null || userIds.length === 0
    ? { title: null, spaceName: null, people: [] }
    : await params.inline.mentionOutsiders({ chatId, userIds, withNames: params.withNames })
  if (outsiders.people.some((person) => !addMentionedUsers || !person.addable)) {
    throw new MentionHeldError(holdText(outsiders, addMentionedUsers))
  }

  return (messages) => {
    if (!addMentionedUsers) return undefined
    const known = new Map(outsiders.people.map((person) => [person.userId, person]))
    const people = (ids: Set<bigint>) => [...ids].map((userId) => known.get(userId) ?? { userId, name: nameOnly(userId), addable: true })
    // Everyone the server added, also someone this check wasn't sure about.
    const added = new Set(messages.flatMap(({ sent }) => sent.addedUserIds ?? []))
    const missed = new Set(messages.flatMap(({ text, sent }) =>
      (linked.get(text) ?? []).filter((id) => !added.has(id) && (known.has(id) || sent.unaddedUserIds?.includes(id)))))
    const thread = outsiders.title == null ? "this thread" : `“${label(outsiders.title)}”`
    return [
      ...(added.size > 0 ? [`Added ${names(people(added))} to ${thread}.`] : []),
      ...(missed.size > 0 ? [`${namesWithIds(people(missed))} couldn't be added to ${thread} and may not see this. Tell the user.`] : []),
    ].join(" ") || undefined
  }
}
