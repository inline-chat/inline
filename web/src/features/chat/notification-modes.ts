/** How a chat notifies: like the account, or its own way (Mac `DialogNotificationSettings`). */

import type { ChatRow, DialogRow } from "@inline/core-protocol"

export type NotificationMode = "default" | NonNullable<DialogRow["notificationMode"]>

const labels: Record<NotificationMode, string> = {
  default: "Default",
  all: "All Messages",
  mentions: "Mentions",
  none: "None",
}

export const NOTIFICATION_MODES = Object.keys(labels) as readonly NotificationMode[]

export const notificationModeLabel = (mode: NotificationMode): string => labels[mode]

export const notificationMode = (dialog: DialogRow | undefined): NotificationMode => dialog?.notificationMode ?? "default"

/** A reply thread without a setting of its own notifies as its parent chat does (`inheritedNotificationMode`). */
export const defaultFollowsParent = (chat: ChatRow | undefined): boolean => chat?.parentChatId !== undefined
