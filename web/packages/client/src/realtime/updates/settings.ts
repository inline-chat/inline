import {
  NotificationSettings_Mode,
  type NotificationSettings,
  type SpaceSettings,
  type UserSettings as ProtocolUserSettings,
} from "@inline-chat/protocol/core"
import { spaceId } from "@inline/ids"
import type { Db } from "../../database"
import {
  DbObjectKind,
  type NotificationMode,
  type UserSettings,
} from "../../database/models"

/*
 * The account's settings (`updateUserSettings`, `GET_USER_SETTINGS`,
 * `UPDATE_USER_SETTINGS`) as one typed row, and a space's settings.
 */

export const USER_SETTINGS_ID = 0 as const

/*
 * Whether reactions notify is not in the stored row: it is kept for the
 * session, from what the server last said or this device last set, and asked
 * for once per session (`AccountCore.ensureSettings`). Every change to it also
 * replaces the stored row, which is what tells the row's readers.
 */
const reactionNotifications = new WeakMap<Db, boolean>()

export const readReactionNotifications = (db: Db): boolean | undefined => reactionNotifications.get(db)

export const setReactionNotifications = (db: Db, on: boolean | undefined) => {
  if (on === undefined) reactionNotifications.delete(db)
  else reactionNotifications.set(db, on)
}

const notificationMode = (
  mode: NotificationSettings_Mode | undefined,
): NotificationMode | undefined => {
  switch (mode) {
    case NotificationSettings_Mode.ALL:
      return "all"
    case NotificationSettings_Mode.NONE:
      return "none"
    case NotificationSettings_Mode.MENTIONS:
      return "mentions"
    case NotificationSettings_Mode.IMPORTANT_ONLY:
      return "importantOnly"
    case NotificationSettings_Mode.ONLY_MENTIONS:
      return "onlyMentions"
    default:
      return undefined
  }
}

const protocolNotificationMode = (
  mode: NotificationMode | undefined,
): NotificationSettings_Mode | undefined => {
  switch (mode) {
    case "all":
      return NotificationSettings_Mode.ALL
    case "none":
      return NotificationSettings_Mode.NONE
    case "mentions":
      return NotificationSettings_Mode.MENTIONS
    case "importantOnly":
      return NotificationSettings_Mode.IMPORTANT_ONLY
    case "onlyMentions":
      return NotificationSettings_Mode.ONLY_MENTIONS
    default:
      return undefined
  }
}

/** Drop undefined keys so the stored row has no noise. */
const defined = <T extends Record<string, unknown>>(value: T): T =>
  Object.fromEntries(
    Object.entries(value).filter(([, entry]) => entry !== undefined),
  ) as T

const notifications = (
  settings: NotificationSettings,
): NonNullable<UserSettings["notifications"]> =>
  defined({
    mode: notificationMode(settings.mode),
    silent: settings.silent,
    zenModeRequiresMention: settings.zenModeRequiresMention,
    zenModeUsesDefaultRules: settings.zenModeUsesDefaultRules,
    zenModeCustomRules: settings.zenModeCustomRules,
    disableDmNotifications: settings.disableDmNotifications,
  })

/**
 * Merge server settings into the stored row. A group the server sent
 * replaces the stored group; a group it left out is kept.
 */
export const mergeUserSettings = (
  existing: UserSettings | undefined,
  settings: ProtocolUserSettings,
): UserSettings => ({
  ...(existing ?? { kind: DbObjectKind.UserSettings, id: USER_SETTINGS_ID }),
  ...(settings.notificationSettings
    ? { notifications: notifications(settings.notificationSettings) }
    : {}),
  ...(settings.privacySettings
    ? {
        privacy: defined({
          shareTimeZone: settings.privacySettings.shareTimeZone,
          appearInGlobalSearch: settings.privacySettings.appearInGlobalSearch,
          timeZone: settings.privacySettings.timeZone,
          focusStatus: settings.privacySettings.focusStatus,
          transcribeVoiceMessages: settings.privacySettings.transcribeVoiceMessages,
        }),
      }
    : {}),
  ...(settings.composeSettings
    ? {
        compose: defined({
          replacePastedLinksWithTitles:
            settings.composeSettings.replacePastedLinksWithTitles,
        }),
      }
    : {}),
  ...(settings.messageGestureSettings
    ? {
        messageGestures: defined({
          doubleTapAction: settings.messageGestureSettings.doubleTapAction,
          holdAction: settings.messageGestureSettings.holdAction,
          swipeToReplyDirection:
            settings.messageGestureSettings.swipeToReplyDirection,
        }),
      }
    : {}),
})

export const userSettingsRef = (db: Db) =>
  db.ref(DbObjectKind.UserSettings, USER_SETTINGS_ID)

export const readUserSettings = (db: Db): UserSettings | undefined =>
  db.get(userSettingsRef(db))

/*
 * What the server said on this connection, and this device's changes on their
 * way there, which are shown on top of it. The server takes what a change
 * leaves out of the notification settings as its default, so a change to one
 * goes out with the others, as they are then: nothing is sent before the
 * server has said them (`userSettingsKnown`).
 */
type Said = { row?: UserSettings; reactions?: boolean; readonly changes: Set<UserSettingsPatch> }
const said = new WeakMap<Db, Said>()

const saidOn = (db: Db): Said => {
  let known = said.get(db)
  if (!known) said.set(db, (known = { changes: new Set() }))
  return known
}

export const userSettingsKnown = (db: Db): boolean => said.get(db)?.row !== undefined

/** A change waits for the settings beside it. */
export const userSettingsNeeded = (db: Db): boolean => {
  const known = said.get(db)
  return known !== undefined && !known.row && [...known.changes].some((change) => change.notifications !== undefined)
}

/** The connection ended: another device may change them before the next one. */
export const forgetUserSettings = (db: Db) => {
  const known = said.get(db)
  if (!known) return
  delete known.row
  delete known.reactions
}

const show = (db: Db, known: Said) => {
  if (!known.row) return
  let row = known.row
  let reactions = known.reactions
  for (const change of known.changes) {
    row = patchUserSettings(row, change)
    reactions = change.notifications?.reactions ?? reactions
  }
  setReactionNotifications(db, reactions)
  db.replace(row)
}

export const applyUserSettings = (db: Db, settings: ProtocolUserSettings) => {
  const known = saidOn(db)
  known.row = mergeUserSettings(known.row ?? readUserSettings(db), settings)
  known.reactions = settings.notificationSettings?.reactions ?? known.reactions ?? readReactionNotifications(db)
  show(db, known)
}

/** This device changes its settings. Before it knows them there is nothing to show the change on. */
export const beginUserSettingsChange = (db: Db, change: UserSettingsPatch) => {
  saidOn(db).changes.add(change)
  const row = readUserSettings(db)
  if (!row) return
  if (change.notifications?.reactions !== undefined) setReactionNotifications(db, change.notifications.reactions)
  db.replace(patchUserSettings(row, change))
}

/** The server has it, or refused it. False when the server has said nothing yet that could be shown instead. */
export const endUserSettingsChange = (db: Db, change: UserSettingsPatch): boolean => {
  const known = saidOn(db)
  known.changes.delete(change)
  show(db, known)
  return known.row !== undefined
}

/** A change as it goes out: with the settings beside it. */
export const wholeUserSettingsChange = (db: Db, change: UserSettingsPatch): UserSettingsPatch =>
  change.notifications ? { ...change, notifications: { ...readUserSettings(db)?.notifications, ...change.notifications } } : change

/** The protocol form of a settings patch, for `UPDATE_USER_SETTINGS`. */
export type UserSettingsPatch = Partial<
  Pick<UserSettings, "privacy" | "compose" | "messageGestures">
> & {
  notifications?: NonNullable<UserSettings["notifications"]> & { reactions?: boolean }
}

export const protocolUserSettings = (
  patch: UserSettingsPatch,
): ProtocolUserSettings => ({
  ...(patch.notifications
    ? {
        notificationSettings: defined({
          mode: protocolNotificationMode(patch.notifications.mode),
          silent: patch.notifications.silent,
          zenModeRequiresMention: patch.notifications.zenModeRequiresMention,
          zenModeUsesDefaultRules: patch.notifications.zenModeUsesDefaultRules,
          zenModeCustomRules: patch.notifications.zenModeCustomRules,
          disableDmNotifications: patch.notifications.disableDmNotifications,
          reactions: patch.notifications.reactions,
        }),
      }
    : {}),
  ...(patch.privacy ? { privacySettings: defined({ ...patch.privacy }) } : {}),
  ...(patch.compose ? { composeSettings: defined({ ...patch.compose }) } : {}),
  ...(patch.messageGestures
    ? { messageGestureSettings: defined({ ...patch.messageGestures }) }
    : {}),
})

/** Overlay a local patch on the stored settings (the optimistic value). `reactions` is not stored. */
export const patchUserSettings = (
  existing: UserSettings | undefined,
  patch: UserSettingsPatch,
): UserSettings => {
  const { reactions: _, ...notifications } = patch.notifications ?? {}
  const base = existing ?? {
    kind: DbObjectKind.UserSettings,
    id: USER_SETTINGS_ID,
  }
  return {
    ...base,
    ...(patch.notifications
      ? { notifications: { ...base.notifications, ...defined(notifications) } }
      : {}),
    ...(patch.privacy
      ? { privacy: { ...base.privacy, ...defined(patch.privacy) } }
      : {}),
    ...(patch.compose
      ? { compose: { ...base.compose, ...defined(patch.compose) } }
      : {}),
    ...(patch.messageGestures
      ? { messageGestures: { ...base.messageGestures, ...defined(patch.messageGestures) } }
      : {}),
  }
}

/** Apply space settings to a stored space; a space not stored is left alone. */
export const applySpaceSettings = (db: Db, settings: SpaceSettings) => {
  const space = db.get(
    db.ref(DbObjectKind.Space, spaceId(settings.spaceId)),
  )
  if (!space) return false
  db.replace({ ...space, gridEnabled: settings.gridEnabled })
  return true
}
