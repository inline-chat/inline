import type { UserRow } from "@inline/core-protocol"

/** What a person shares, for their card (`InfoParts.tsx`): each part only when it is. */
export type PersonParts = { readonly bio?: string; readonly username?: string; readonly email?: string }

export const personParts = ({ bio, username, email }: UserRow): PersonParts | undefined => {
  const person = {
    ...(bio?.trim() ? { bio: bio.trim() } : {}),
    ...(username ? { username: `@${username}` } : {}),
    ...(email ? { email } : {}),
  }
  return Object.keys(person).length > 0 ? person : undefined
}
