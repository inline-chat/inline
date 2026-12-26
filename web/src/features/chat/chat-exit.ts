/**
 * The one way out of a thread the chat menu offers (Mac
 * `ChatDestructiveActionResolver`): its creator (or anyone, when the creator
 * is not known) deletes it; anyone else leaves a private space thread. A
 * direct chat, a public thread someone else made and a reply thread offer
 * neither.
 */

import type { ChatRow, MemberRole } from "@inline/core-protocol"
import type { UserID } from "@inline/ids"

export type ChatExit = "delete" | "leave"

export const chatExit = (chat: ChatRow | undefined, viewerId: UserID): ChatExit | undefined => {
  if (!chat || chat.peerUserId !== undefined || chat.parentChatId !== undefined) return undefined
  if (chat.createdBy === undefined || chat.createdBy === viewerId) return "delete"
  if (chat.spaceId !== undefined && chat.isPublic !== true) return "leave"
  return undefined
}

/**
 * Whether the viewer may delete the thread at all (the server's rule,
 * `ensureDeleteAllowed`), for Chat Info: its creator, and the admins of its
 * space. `role`: the viewer's in that space.
 */
export const canDeleteChat = (chat: ChatRow | undefined, viewerId: UserID, role: MemberRole | undefined): boolean => {
  if (!chat || chat.peerUserId !== undefined) return false
  if (chat.createdBy === undefined || chat.createdBy === viewerId) return true
  return chat.spaceId !== undefined && (role === "owner" || role === "admin")
}
