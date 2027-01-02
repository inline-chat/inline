import { z } from "zod/v4"

export enum UserSettingsNotificationsMode {
  All = "1",
  None = "2",
  Mentions = "3",
  ImportantOnly = "4",
  OnlyMentions = "5",
}

export const defaultNotificationSettings = {
  mode: UserSettingsNotificationsMode.All,
  silent: false,
  disableDmNotifications: false,
} as const

/** Reaction notifications for everyone who never used the switch. Changing it changes them all; choices stay. */
export const REACTION_NOTIFICATIONS_DEFAULT: boolean = true

export const defaultPrivacySettings = {
  shareTimeZone: true,
  appearInGlobalSearch: true,
  transcribeVoiceMessages: true,
} as const

/** Upper bound for each privacy exception list. */
export const PRIVACY_RULE_MAX_TARGETS = 500

/** Who can see one piece of a user's information. The owner always can. */
export const PrivacyRuleSchema = z.object({
  audience: z.enum(["everyone", "nobody"]),
  /** User IDs that can see it when audience is nobody. */
  alwaysShare: z.array(z.number().int().positive()).max(PRIVACY_RULE_MAX_TARGETS).optional().default([]),
  /** User IDs that cannot see it when audience is everyone. */
  neverShare: z.array(z.number().int().positive()).max(PRIVACY_RULE_MAX_TARGETS).optional().default([]),
})

export type PrivacyRule = z.output<typeof PrivacyRuleSchema>
export type PrivacyRuleInput = z.input<typeof PrivacyRuleSchema>

export const defaultComposeSettings = {
  replacePastedLinksWithTitles: false,
} as const

const messageGestureAction = z.enum([
  "none", "toggleAck", "reply", "toggleHeart", "toggleThumbsUp", "reactionsMenu",
])

export const MessageGestureSettingsSchema = z.object({
  doubleTapAction: messageGestureAction.optional(),
  holdAction: messageGestureAction.optional(),
  swipeToReplyDirection: z.enum(["leftToRight", "rightToLeft"]).optional(),
})

const minuteOfDay = z.number().int().min(0).max(24 * 60 - 1)

export const NightScheduleSchema = z.object({
  /** Off keeps the times for next time. */
  enabled: z.boolean(),
  /** An end before the start is the next morning. */
  startMinute: minuteOfDay,
  endMinute: minuteOfDay,
})

export type NightSchedule = z.output<typeof NightScheduleSchema>

export const UserSettingsGeneralSchema = z.object({
  messageGestures: MessageGestureSettingsSchema.optional(),
  /** Default notifications for all of your chats */
  notifications: z
    .object({
      /** Default mode for notifications */
      mode: z.enum(UserSettingsNotificationsMode).optional().default(defaultNotificationSettings.mode),

      /** If true, no sound will be played for notifications */
      silent: z.boolean().optional().default(defaultNotificationSettings.silent),

      /** If true, direct message notifications are disabled */
      disableDmNotifications: z.boolean().optional().default(defaultNotificationSettings.disableDmNotifications),

      /**
       * Saved with false filled in for everyone until 2026-12-25, so only true counts as a choice here.
       * Read it through `reactionNotificationsEnabled`.
       */
      reactions: z.boolean().optional(),

      /** What the user picked for reaction notifications. Absent means they never used the switch. */
      reactionsChoice: z.boolean().optional(),
    })
    .optional()
    .default(defaultNotificationSettings),
  privacy: z
    .object({
      shareTimeZone: z.boolean().optional().default(defaultPrivacySettings.shareTimeZone),
      appearInGlobalSearch: z.boolean().optional().default(defaultPrivacySettings.appearInGlobalSearch),
      /** If false, this user's voice messages are not sent to a transcription service. */
      transcribeVoiceMessages: z.boolean().optional().default(defaultPrivacySettings.transcribeVoiceMessages),
      /** Authoritative once written; shareTimeZone mirrors it for older clients. */
      timeZone: PrivacyRuleSchema.optional(),
      /** Who sees Focus status. Absent means nobody. */
      focusStatus: PrivacyRuleSchema.optional(),
      /** IANA time zone the user picked. Absent means automatic, from their Apple devices. */
      manualTimeZone: z.string().max(64).optional(),
    })
    .optional()
    .default(defaultPrivacySettings),
  compose: z
    .object({
      replacePastedLinksWithTitles: z
        .boolean()
        .optional()
        .default(defaultComposeSettings.replacePastedLinksWithTitles),
    })
    .optional()
    .default(defaultComposeSettings),
  /** Pushes arrive without sound at night, in the user's time zone. Absent means never set. */
  nightSchedule: NightScheduleSchema.optional(),
})

export type UserSettingsGeneralInput = z.input<typeof UserSettingsGeneralSchema>
export type UserSettingsGeneral = z.output<typeof UserSettingsGeneralSchema>

/** Whether the user is notified when someone reacts to their message: their choice, or the default. */
export const reactionNotificationsEnabled = (general: UserSettingsGeneral | null | undefined): boolean => {
  const notifications = general?.notifications
  if (notifications?.reactionsChoice !== undefined) return notifications.reactionsChoice
  return notifications?.reactions === true || REACTION_NOTIFICATIONS_DEFAULT
}
