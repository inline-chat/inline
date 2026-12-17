import { AgentGrantRequirement, MessageAction_Style, MessageActions } from "@inline-chat/protocol/core"
import type { DbMessage, DbUser } from "@in/server/db/schema"
import { resolveAgentAccess, satisfiesGrantRequirement } from "@in/server/modules/agents/grants"
import { decryptBinary } from "@in/server/modules/encryption/encryption"
import { UsersModel } from "@in/server/db/models/users"
import { Log } from "@in/server/utils/log"

/** A bot callback button the recipient can press from the notification itself. */
export type NotificationButton = {
  id: string
  title: string
  style?: "primary" | "destructive"
}

export const maxNotificationButtons = 3
const maxButtonTitleLength = 64
const maxButtonIdLength = 128

const log = new Log("notifications.buttons")

type Candidate = { button: NotificationButton; requiredGrant: AgentGrantRequirement }

/**
 * Buttons that can run without opening the app: callbacks with no confirm step. Forms, widgets,
 * links, copy and compose stay in the chat. Not capped: the cap applies after the grant check.
 */
export const notificationButtonCandidates = (actions: MessageActions | null | undefined): Candidate[] => {
  const candidates: Candidate[] = []
  for (const row of actions?.rows ?? []) {
    for (const action of row.actions) {
      if (action.action.oneofKind !== "callback" || action.confirm) continue
      const id = action.actionId.trim()
      const title = action.text.trim()
      if (!id || !title || id.length > maxButtonIdLength) continue
      if (candidates.some((candidate) => candidate.button.id === id)) continue
      const style =
        action.style === MessageAction_Style.PRIMARY
          ? "primary"
          : action.style === MessageAction_Style.DESTRUCTIVE
            ? "destructive"
            : undefined
      candidates.push({
        button: { id, title: title.slice(0, maxButtonTitleLength), ...(style ? { style } : {}) },
        requiredGrant: action.requiredGrant,
      })
    }
  }
  return candidates
}

/** Buttons `recipientUserId` may press, the same grant check `invokeMessageAction` makes. */
export const notificationButtonsForRecipient = async ({
  actions,
  sender,
  recipientUserId,
}: {
  actions: MessageActions | null | undefined
  sender: DbUser
  recipientUserId: number
}): Promise<NotificationButton[]> => {
  if (!sender.bot) return []
  const candidates = notificationButtonCandidates(actions)
  if (candidates.length === 0) return []
  let access: Awaited<ReturnType<typeof resolveAgentAccess>> | undefined
  const buttons: NotificationButton[] = []
  for (const candidate of candidates) {
    if (buttons.length === maxNotificationButtons) break
    if (candidate.requiredGrant !== AgentGrantRequirement.NONE) {
      access ??= await resolveAgentAccess(sender, recipientUserId)
      if (!satisfiesGrantRequirement(access, candidate.requiredGrant)) continue
    }
    buttons.push(candidate.button)
  }
  return buttons
}

/** Decrypts a stored message's actions, or undefined when it has none or they don't decode. */
export const storedMessageActions = (
  message: Pick<DbMessage, "actionsEncrypted" | "actionsIv" | "actionsTag">,
): MessageActions | undefined => {
  if (!message.actionsEncrypted || !message.actionsIv || !message.actionsTag) return undefined
  try {
    return MessageActions.fromBinary(
      decryptBinary({ encrypted: message.actionsEncrypted, iv: message.actionsIv, authTag: message.actionsTag }),
    )
  } catch (error) {
    log.warn("Failed to decode message actions for a notification", { error })
    return undefined
  }
}

/**
 * Per message: decrypts its actions and looks the sender up once, and only when it has candidate
 * buttons. The returned function checks one recipient's grants. Neither ever throws; a failure
 * means no buttons, never no notification.
 */
export const notificationButtonsResolver = (
  message: Pick<DbMessage, "fromId" | "actionsEncrypted" | "actionsIv" | "actionsTag">,
): ((recipientUserId: number) => Promise<NotificationButton[] | undefined>) => {
  const actions = storedMessageActions(message)
  if (notificationButtonCandidates(actions).length === 0) return async () => undefined
  let sender: Promise<DbUser | undefined> | undefined
  return async (recipientUserId) => {
    try {
      sender ??= UsersModel.getUserById(message.fromId)
      const resolved = await sender
      if (!resolved) return undefined
      const buttons = await notificationButtonsForRecipient({ actions, sender: resolved, recipientUserId })
      return buttons.length > 0 ? buttons : undefined
    } catch (error) {
      log.warn("Failed to resolve notification buttons", { error, senderUserId: message.fromId, recipientUserId })
      return undefined
    }
  }
}

/** One recipient's buttons; a failure means no buttons. */
export const safeNotificationButtonsForRecipient = async (
  input: Parameters<typeof notificationButtonsForRecipient>[0],
): Promise<NotificationButton[] | undefined> => {
  try {
    const buttons = await notificationButtonsForRecipient(input)
    return buttons.length > 0 ? buttons : undefined
  } catch (error) {
    log.warn("Failed to resolve notification buttons", { error, recipientUserId: input.recipientUserId })
    return undefined
  }
}
