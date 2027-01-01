import {
  PrivacyRule_Audience,
  type PrivacyRule,
  type QuietHours as ProtocolQuietHours,
  type UserSettings,
} from "@inline-chat/protocol/core"
import {
  MessageGestureSettingsSchema,
  PRIVACY_RULE_MAX_TARGETS,
  type PrivacyRuleInput,
  type QuietHours,
  type UserSettingsGeneralInput,
} from "@in/server/db/models/userSettings/types"
import type { PrivacyPatch } from "@in/server/modules/privacy/privacyRules"
import { RealtimeRpcError } from "@in/server/realtime/errors"
import { validateIanaTimezone } from "@in/server/utils/validate"
import { decodeProtocolNotificationMode } from "@in/server/modules/notifications/notificationSettingsCompat"

export const decodeUserSettings = (userSettings?: UserSettings): UserSettingsGeneralInput | undefined => {
  if (!userSettings) {
    return undefined
  }

  const notificationSettings = userSettings.notificationSettings
  const privacySettings = userSettings.privacySettings
  const messageGestures = userSettings.messageGestureSettings
  const composeSettings = userSettings.composeSettings
  if (!notificationSettings && !privacySettings && !composeSettings && !messageGestures) {
    return undefined
  }

  const notifications = notificationSettings
    ? (() => {
        const { mode, disableDmNotifications } = decodeProtocolNotificationMode(notificationSettings)
        // Older clients always send the mode and mean "off" by an absent sound or DM flag.
        const savesMode =
          notificationSettings.mode !== undefined ||
          notificationSettings.silent !== undefined ||
          notificationSettings.disableDmNotifications !== undefined
        return {
          ...(savesMode ? { mode, silent: notificationSettings.silent ?? false, disableDmNotifications } : {}),
          // Clients that predate the field leave it unchanged.
          // `reactions` keeps the choice readable by servers from before `reactionsChoice`.
          ...(notificationSettings.reactions !== undefined
            ? { reactions: notificationSettings.reactions, reactionsChoice: notificationSettings.reactions }
            : {}),
          ...(notificationSettings.quietUntil !== undefined
            ? { quietUntil: Number(notificationSettings.quietUntil) }
            : {}),
          ...(notificationSettings.quietHours
            ? { quietHours: decodeQuietHours(notificationSettings.quietHours) }
            : {}),
        }
      })()
    : undefined

  return {
    notifications,
    messageGestures: messageGestures ? MessageGestureSettingsSchema.parse(messageGestures) : undefined,
    privacy: privacySettings ? decodePrivacyPatch(privacySettings) : undefined,
    compose: composeSettings
      ? {
          replacePastedLinksWithTitles: composeSettings.replacePastedLinksWithTitles ?? false,
        }
      : undefined,
  }
}

const decodeQuietHours = (hours: ProtocolQuietHours): QuietHours => ({
  enabled: hours.enabled,
  startMinute: hours.startMinute,
  endMinute: hours.endMinute,
  ...(hours.skipUntil !== undefined ? { skipUntil: Number(hours.skipUntil) } : {}),
})

/** Absent fields stay absent so a partial save leaves them unchanged. */
const decodePrivacyPatch = (settings: NonNullable<UserSettings["privacySettings"]>): PrivacyPatch => {
  const patch: PrivacyPatch = {}
  if (settings.shareTimeZone !== undefined) patch.shareTimeZone = settings.shareTimeZone
  if (settings.appearInGlobalSearch !== undefined) patch.appearInGlobalSearch = settings.appearInGlobalSearch
  if (settings.transcribeVoiceMessages !== undefined) patch.transcribeVoiceMessages = settings.transcribeVoiceMessages
  if (settings.timeZone) patch.timeZone = decodePrivacyRule(settings.timeZone)
  if (settings.focusStatus) patch.focusStatus = decodePrivacyRule(settings.focusStatus)
  if (settings.manualTimeZone !== undefined) {
    const timeZone = settings.manualTimeZone.trim()
    if (timeZone && !validateIanaTimezone(timeZone)) throw RealtimeRpcError.BadRequest()
    patch.manualTimeZone = timeZone
  }
  return patch
}

export const decodePrivacyRule = (rule: PrivacyRule): PrivacyRuleInput => {
  const audience =
    rule.audience === PrivacyRule_Audience.EVERYONE
      ? "everyone"
      : rule.audience === PrivacyRule_Audience.NOBODY
        ? "nobody"
        : undefined
  if (!audience) throw RealtimeRpcError.BadRequest()
  if (rule.alwaysShare.length > PRIVACY_RULE_MAX_TARGETS || rule.neverShare.length > PRIVACY_RULE_MAX_TARGETS) {
    throw RealtimeRpcError.BadRequest()
  }

  // Target kinds this server does not know are dropped.
  const userIds = (targets: PrivacyRule["alwaysShare"]) =>
    targets.flatMap((target) => (target.target.oneofKind === "userId" ? [Number(target.target.userId)] : []))

  return { audience, alwaysShare: userIds(rule.alwaysShare), neverShare: userIds(rule.neverShare) }
}
