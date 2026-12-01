/**
 * The one way out of a thread the chat menu offers (Mac
 * `ChatDestructiveActionResolver`): its creator (or anyone, when the creator
 * is not known) deletes it; anyone else leaves a private space thread. A
 * direct chat, a public thread someone else made and a reply thread offer
 * neither.
 */

import type { ChatRow } from "@inline/core-protocol"
import type { UserID } from "@inline/ids"

export type ChatExit = "delete" | "leave"

export const chatExit = (chat: ChatRow | undefined, viewerId: UserID): ChatExit | undefined => {
  if (!chat || chat.peerUserId !== undefined || chat.parentChatId !== undefined) return undefined
  if (chat.createdBy === undefined || chat.createdBy === viewerId) return "delete"
  if (chat.spaceId !== undefined && chat.isPublic !== true) return "leave"
  return undefined
}
