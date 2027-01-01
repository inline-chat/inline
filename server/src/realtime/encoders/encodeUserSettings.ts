import {
  PrivacyRule_Audience,
  type PrivacyRule as ProtocolPrivacyRule,
  type UserSettings,
} from "@inline-chat/protocol/core"
import {
  defaultComposeSettings,
  defaultNotificationSettings,
  defaultPrivacySettings,
  reactionNotificationsEnabled,
  type PrivacyRule,
  type UserSettingsGeneral,
} from "@in/server/db/models/userSettings/types"
import { effectiveFocusRule, effectiveTimeZoneRule, legacyShareFlag } from "@in/server/modules/privacy/privacyRules"
import { encodeProtocolNotificationMode } from "@in/server/modules/notifications/notificationSettingsCompat"

export const encodeUserSettings = ({ general }: { general?: UserSettingsGeneral | null }): UserSettings => {
  // Sent even when nothing is saved, so the apps follow the server's defaults.
  const notifications = general?.notifications ?? defaultNotificationSettings
  const { mode, disableDmNotifications } = encodeProtocolNotificationMode(
    notifications.mode,
    notifications.disableDmNotifications,
  )

  const timeZoneRule = effectiveTimeZoneRule(general?.privacy ?? defaultPrivacySettings)

  return {
    notificationSettings: {
      mode,
      silent: notifications.silent,
      disableDmNotifications,
      reactions: reactionNotificationsEnabled(general),
    },
    messageGestureSettings: general?.messageGestures,
    privacySettings: {
      shareTimeZone: legacyShareFlag(timeZoneRule),
      appearInGlobalSearch:
        general?.privacy.appearInGlobalSearch ?? defaultPrivacySettings.appearInGlobalSearch,
      transcribeVoiceMessages:
        general?.privacy.transcribeVoiceMessages ?? defaultPrivacySettings.transcribeVoiceMessages,
      timeZone: encodePrivacyRule(timeZoneRule),
      focusStatus: encodePrivacyRule(effectiveFocusRule(general?.privacy)),
      manualTimeZone: general?.privacy.manualTimeZone ?? "",
    },
    composeSettings: {
      replacePastedLinksWithTitles:
        general?.compose.replacePastedLinksWithTitles ?? defaultComposeSettings.replacePastedLinksWithTitles,
    },
    nightSchedule: general?.nightSchedule,
  }
}

export const encodePrivacyRule = (rule: PrivacyRule): ProtocolPrivacyRule => {
  const targets = (ids: number[]) =>
    ids.map((id) => ({ target: { oneofKind: "userId" as const, userId: BigInt(id) } }))
  return {
    audience: rule.audience === "everyone" ? PrivacyRule_Audience.EVERYONE : PrivacyRule_Audience.NOBODY,
    alwaysShare: targets(rule.alwaysShare),
    neverShare: targets(rule.neverShare),
  }
}
