/**
 * Who may delete a chat's history for everyone (the server's rule,
 * `ensureCanClearHistory`): either person in a direct chat; in a thread, its
 * creator or the space's admins. Apart from the dialog (`clear-history.ts`)
 * so the toolbar's first load does not carry it.
 */

import type { ChatRow, MemberRow } from "@inline/core-protocol"
import type { UserID } from "@inline/ids"

/** Whether the viewer may delete the chat's history for everyone. `member` is the viewer's row in the chat's space. */
export const canClearHistory = (chat: ChatRow | undefined, viewerId: UserID, member: MemberRow | undefined): boolean => {
  if (!chat || chat.parentChatId !== undefined) return false
  if (chat.peerUserId !== undefined) return true
  if (chat.createdBy === viewerId) return true
  return member !== undefined && member.spaceId === chat.spaceId && (member.role === "owner" || member.role === "admin")
}
