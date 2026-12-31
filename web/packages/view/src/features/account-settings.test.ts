import { describe, expect, it } from "vitest"
import type { SettingsRow } from "@inline/core-protocol"
import { rowKeyOf } from "@inline/core-protocol"
import { AccountSession } from "./account-session"
import { AccountSettings } from "./account-settings"
import { coreResource, harness, uid } from "./test-support"

const setup = async () => {
  const h = harness()
  const session = new AccountSession({
    userId: uid(1),
    token: "t",
    clock: h.time,
    residentChats: 1,
    platform: "mac",
    connect: () => h.connection(),
  })
  const coreSub = h.sub((query) => query.kind === "core")
  h.endpoint.patch({ resources: [{ sub: coreSub, value: coreResource() }] })
  const settings = new AccountSettings(session)
  await h.flush()
  const sub = h.sub((query) => query.kind === "userSettings")
  const show = async (row: SettingsRow) => {
    h.endpoint.patch({ rows: [{ op: "upsert", row }], lists: [{ sub, op: "replace", keys: [rowKeyOf(row)] }] })
    await h.flush()
  }
  return { ...h, settings, show }
}

describe("AccountSettings", () => {
  it("reads the account's notification mode, all until the row is here, and the legacy name as mentions", async () => {
    const s = await setup()
    expect(s.settings.notificationMode.peek()).toBe("all")
    await s.show({ kind: "settings", id: "account", notifications: { mode: "onlyMentions" } })
    expect(s.settings.notificationMode.peek()).toBe("onlyMentions")
    await s.show({ kind: "settings", id: "account", notifications: { mode: "importantOnly" } })
    expect(s.settings.notificationMode.peek()).toBe("mentions")
    // How the server answers "only mentions".
    await s.show({ kind: "settings", id: "account", notifications: { mode: "mentions", disableDmNotifications: true } })
    expect(s.settings.notificationMode.peek()).toBe("onlyMentions")
    await s.show({ kind: "settings", id: "account", notifications: { mode: "all", disableDmNotifications: true } })
    expect(s.settings.notificationMode.peek()).toBe("all")
  })

  it("sets the mode as the Mac does: only mentions also turns off DM notifications, the others turn it back on", async () => {
    const s = await setup()
    s.settings.setNotificationMode("onlyMentions")
    expect(s.endpoint.commands("intent").at(-1)!.intent).toEqual({
      kind: "updateUserSettings",
      patch: { notifications: { mode: "onlyMentions", disableDmNotifications: true } },
    })
    s.settings.setNotificationMode("all")
    expect(s.endpoint.commands("intent").at(-1)!.intent).toEqual({
      kind: "updateUserSettings",
      patch: { notifications: { mode: "all", disableDmNotifications: false } },
    })
  })

  it("reads the way a finger replies, left until the account says right", async () => {
    const s = await setup()
    expect(s.settings.swipeToReply.peek()).toBe(-1)
    await s.show({ kind: "settings", id: "account", messageGestures: { swipeToReplyDirection: "leftToRight" } })
    expect(s.settings.swipeToReply.peek()).toBe(1)
  })

  it("reads and sets whether reactions notify, on until the server says otherwise", async () => {
    const s = await setup()
    expect(s.settings.reactionNotifications.peek()).toBe(true)
    await s.show({ kind: "settings", id: "account", notifications: { mode: "all", reactions: false } })
    expect(s.settings.reactionNotifications.peek()).toBe(false)
    s.settings.setReactionNotifications(true)
    expect(s.endpoint.commands("intent").at(-1)!.intent).toEqual({ kind: "updateUserSettings", patch: { notifications: { reactions: true } } })
  })

  it("reads and sets the privacy switches, both on until the server says otherwise", async () => {
    const s = await setup()
    expect(s.settings.appearInGlobalSearch.peek()).toBe(true)
    expect(s.settings.transcribeVoiceMessages.peek()).toBe(true)
    await s.show({ kind: "settings", id: "account", privacy: { appearInGlobalSearch: false, transcribeVoiceMessages: false } })
    expect(s.settings.appearInGlobalSearch.peek()).toBe(false)
    expect(s.settings.transcribeVoiceMessages.peek()).toBe(false)
    s.settings.setTranscribeVoiceMessages(true)
    expect(s.endpoint.commands("intent").at(-1)!.intent).toEqual({
      kind: "updateUserSettings",
      patch: { privacy: { transcribeVoiceMessages: true } },
    })
    s.settings.setAppearInGlobalSearch(true)
    expect(s.endpoint.commands("intent").at(-1)!.intent).toEqual({
      kind: "updateUserSettings",
      patch: { privacy: { appearInGlobalSearch: true } },
    })
    expect(s.settings.shareTimeZone.peek()).toBe(true)
    await s.show({ kind: "settings", id: "account", privacy: { appearInGlobalSearch: true, transcribeVoiceMessages: true, shareTimeZone: false } })
    expect(s.settings.shareTimeZone.peek()).toBe(false)
    s.settings.setShareTimeZone(true)
    expect(s.endpoint.commands("intent").at(-1)!.intent).toEqual({ kind: "updateUserSettings", patch: { privacy: { shareTimeZone: true } } })
  })
})
