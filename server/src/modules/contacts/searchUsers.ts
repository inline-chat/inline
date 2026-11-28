import { UsersModel } from "@in/server/db/models/users"
import type { DbFile, DbUser } from "@in/server/db/schema"
import { reachableUsers } from "@in/server/modules/agents/access"
import { findContacts, normalizeContactQuery } from "@in/server/modules/contacts/contacts"

export type UserSearchResult = { user: DbUser; photoFile?: DbFile | undefined }

/**
 * People search for pickers (new chat, privacy exceptions, mentions).
 *
 * Two lookups, like Telegram's `contacts.search`: the actor's contacts (shared
 * spaces, chats and DMs, matched by name or username) and global discovery
 * (public usernames of people who appear in global search). Hiding from global
 * search hides you from strangers, never from people you already share a space
 * or chat with. An exact username comes first, then contacts, then strangers.
 */
export async function searchUsers(actor: DbUser, rawQuery: string, limit: number): Promise<UserSearchResult[]> {
  const query = normalizeContactQuery(rawQuery)
  if (query.length < 2 || query.length > 64 || query.includes("@") || /^\+?[\d\s().-]+$/.test(query)) return []

  const [contacts, discovered] = await Promise.all([
    findContacts({ query, limit }, actor),
    UsersModel.searchUsers({ query, limit, excludeUserId: actor.id, includeBotCreatorId: actor.id }),
  ])
  // A bot shows up only for people who can reach it, even by its exact username.
  // Contacts already passed that check.
  const strangers = await reachableUsers(discovered, actor.id)

  const seen = new Set<number>([actor.id])
  const merged: UserSearchResult[] = []
  const take = (entry: UserSearchResult) => {
    if (merged.length >= limit || seen.has(entry.user.id)) return
    seen.add(entry.user.id)
    merged.push({ user: entry.user, photoFile: entry.photoFile })
  }
  const all = [...contacts, ...strangers]
  const exact = all.find(({ user }) => user.username?.toLowerCase() === query)
  if (exact) take(exact)
  for (const entry of all) take(entry)
  return merged
}
