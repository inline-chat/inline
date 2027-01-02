import {
  DialogNotificationSettings,
  DialogNotificationSettings_Mode,
  type DialogNotificationSettings as DialogNotificationSettingsMessage,
} from "@inline-chat/protocol/core"
import { UserSettingsNotificationsMode } from "@in/server/db/models/userSettings/types"

export const decodeDialogNotificationSettings = (
  binary: Uint8Array | null | undefined,
): DialogNotificationSettingsMessage | undefined => {
  if (!binary || binary.length === 0) {
    return undefined
  }

  try {
    return DialogNotificationSettings.fromBinary(binary)
  } catch {
    return undefined
  }
}

export const encodeDialogNotificationSettings = (
  settings: DialogNotificationSettingsMessage | null | undefined,
): Uint8Array | null => {
  if (!settings) {
    return null
  }

  return DialogNotificationSettings.toBinary(settings)
}

export const isValidDialogNotificationMode = (mode: DialogNotificationSettings_Mode | undefined): boolean => {
  return (
    mode === DialogNotificationSettings_Mode.ALL ||
    mode === DialogNotificationSettings_Mode.MENTIONS ||
    mode === DialogNotificationSettings_Mode.NONE
  )
}

/**
 * Whether any message in a DM counts as one to you. The global "Any message to you"
 * says so. "Mentions" chosen for one DM means what its menu says: mentions and replies.
 */
export const dmMessagesCountAsMentions = (settings: DialogNotificationSettingsMessage | undefined): boolean =>
  settings?.mode !== DialogNotificationSettings_Mode.MENTIONS

export const resolveEffectiveNotificationMode = ({
  globalMode,
  dialogNotificationSettings,
}: {
  globalMode: UserSettingsNotificationsMode | undefined
  dialogNotificationSettings: DialogNotificationSettingsMessage | undefined
}): UserSettingsNotificationsMode | undefined => {
  const mode = dialogNotificationSettings?.mode
  if (mode == null) {
    return globalMode
  }

  switch (mode) {
    case DialogNotificationSettings_Mode.ALL:
      return UserSettingsNotificationsMode.All
    case DialogNotificationSettings_Mode.MENTIONS:
      return UserSettingsNotificationsMode.Mentions
    case DialogNotificationSettings_Mode.NONE:
      return UserSettingsNotificationsMode.None
    default:
      return globalMode
  }
}
