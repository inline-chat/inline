import { describe, expect, test } from "bun:test"
import { NotificationSettings_Mode, UserSettings, type NotificationSettings } from "@inline-chat/protocol/core"
import {
  REACTION_NOTIFICATIONS_DEFAULT,
  reactionNotificationsEnabled,
  UserSettingsGeneralSchema,
  UserSettingsNotificationsMode,
} from "@in/server/db/models/userSettings/types"
import { decodeUserSettings } from "./decodeUserSettings"
import { encodeUserSettings } from "../encoders/encodeUserSettings"

describe("reaction notification setting", () => {
  test("is on by default, also for accounts that never saved a setting", () => {
    expect(REACTION_NOTIFICATIONS_DEFAULT).toBe(true)
    expect(encodeUserSettings({ general: null }).notificationSettings).toEqual({
      mode: NotificationSettings_Mode.ALL,
      silent: false,
      disableDmNotifications: false,
      reactions: true,
    })
    expect(encodeUserSettings({ general: UserSettingsGeneralSchema.parse({}) }).notificationSettings?.reactions).toBe(true)
  })

  test("saving another setting does not save the default as a choice", () => {
    const decoded = decodeUserSettings({ notificationSettings: { mode: NotificationSettings_Mode.ALL, silent: true } })
    const stored = JSON.parse(JSON.stringify(UserSettingsGeneralSchema.parse(decoded)))
    expect("reactions" in stored.notifications).toBe(false)
    expect("reactionsChoice" in stored.notifications).toBe(false)
  })

  test("the false that earlier servers filled in is not a choice, their true is", () => {
    const filledIn = UserSettingsGeneralSchema.parse({ notifications: { reactions: false } })
    expect(reactionNotificationsEnabled(filledIn)).toBe(REACTION_NOTIFICATIONS_DEFAULT)
    expect(reactionNotificationsEnabled(UserSettingsGeneralSchema.parse({ notifications: { reactions: true } }))).toBe(true)
  })

  test("turning it off stays off", () => {
    const decoded = decodeUserSettings({
      notificationSettings: { mode: NotificationSettings_Mode.ALL, silent: false, reactions: false },
    })
    const stored = UserSettingsGeneralSchema.parse(JSON.parse(JSON.stringify(UserSettingsGeneralSchema.parse(decoded))))
    expect(reactionNotificationsEnabled(stored)).toBe(false)
    expect(encodeUserSettings({ general: stored }).notificationSettings?.reactions).toBe(false)
  })

  test("round trips through storage and the wire", () => {
    const settings = { notificationSettings: { mode: NotificationSettings_Mode.ALL, silent: false, reactions: true } }
    const decoded = decodeUserSettings(UserSettings.fromBinary(UserSettings.toBinary(settings)))
    const stored = UserSettingsGeneralSchema.parse(decoded)
    expect(stored.notifications.reactionsChoice).toBe(true)
    expect(encodeUserSettings({ general: stored }).notificationSettings?.reactions).toBe(true)
  })

  test("a change to one setting leaves the others as they are", () => {
    const current = UserSettingsGeneralSchema.parse({
      notifications: { mode: UserSettingsNotificationsMode.OnlyMentions, silent: true, disableDmNotifications: true },
    })
    const saved = (notificationSettings: NotificationSettings) => {
      const decoded = decodeUserSettings(UserSettings.fromBinary(UserSettings.toBinary({ notificationSettings })))
      return UserSettingsGeneralSchema.parse({ notifications: { ...current.notifications, ...decoded?.notifications } }).notifications
    }
    expect(saved({ reactions: false })).toEqual({
      ...current.notifications, reactions: false, reactionsChoice: false,
    })
    expect(saved({ silent: false })).toEqual({ ...current.notifications, silent: false })
    expect(saved({ mode: NotificationSettings_Mode.ALL })).toEqual({
      ...current.notifications, mode: UserSettingsNotificationsMode.All, disableDmNotifications: false,
    })
    // A first save still fills in the rest.
    expect(UserSettingsGeneralSchema.parse(decodeUserSettings({ notificationSettings: { reactions: true } })).notifications)
      .toMatchObject({ mode: UserSettingsNotificationsMode.All, silent: false })
  })

  test("older clients that omit it leave it unchanged", () => {
    const decoded = decodeUserSettings({ notificationSettings: { mode: NotificationSettings_Mode.NONE, silent: true } })
    expect(decoded?.notifications).toBeDefined()
    expect("reactions" in (decoded?.notifications ?? {})).toBe(false)
    const current = UserSettingsGeneralSchema.parse({ notifications: { reactionsChoice: false } })
    const merged = UserSettingsGeneralSchema.parse({ notifications: { ...current.notifications, ...decoded?.notifications } })
    expect(reactionNotificationsEnabled(merged)).toBe(false)
    expect(merged.notifications.mode).toBe(UserSettingsGeneralSchema.parse({ notifications: { mode: "2" } }).notifications.mode)
  })
})
