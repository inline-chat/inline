import { describe, expect, test } from "bun:test"
import { NotificationSettings_Mode, UserSettings } from "@inline-chat/protocol/core"
import { UserSettingsGeneralSchema } from "@in/server/db/models/userSettings/types"
import { decodeUserSettings } from "./decodeUserSettings"
import { encodeUserSettings } from "../encoders/encodeUserSettings"

describe("reaction notification setting", () => {
  test("is off by default", () => {
    const stored = UserSettingsGeneralSchema.parse({})
    expect(stored.notifications.reactions).toBe(false)
    expect(encodeUserSettings({ general: stored }).notificationSettings?.reactions).toBe(false)
  })

  test("round trips through storage and the wire", () => {
    const settings = { notificationSettings: { mode: NotificationSettings_Mode.ALL, silent: false, reactions: true } }
    const decoded = decodeUserSettings(UserSettings.fromBinary(UserSettings.toBinary(settings)))
    const stored = UserSettingsGeneralSchema.parse(decoded)
    expect(stored.notifications.reactions).toBe(true)
    expect(encodeUserSettings({ general: stored }).notificationSettings?.reactions).toBe(true)
  })

  test("older clients that omit it leave it unchanged", () => {
    const decoded = decodeUserSettings({ notificationSettings: { mode: NotificationSettings_Mode.NONE, silent: true } })
    expect(decoded?.notifications).toBeDefined()
    expect("reactions" in (decoded?.notifications ?? {})).toBe(false)
    const current = UserSettingsGeneralSchema.parse({ notifications: { reactions: true } })
    const merged = UserSettingsGeneralSchema.parse({ notifications: { ...current.notifications, ...decoded?.notifications } })
    expect(merged.notifications.reactions).toBe(true)
    expect(merged.notifications.mode).toBe(UserSettingsGeneralSchema.parse({ notifications: { mode: "2" } }).notifications.mode)
  })
})
