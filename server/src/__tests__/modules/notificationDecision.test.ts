import { describe, expect, test } from "bun:test"
import { DialogNotificationSettings_Mode } from "@inline-chat/protocol/core"
import { UserSettingsNotificationsMode } from "@in/server/db/models/userSettings/types"
import { decideNotification } from "@in/server/modules/notifications/decision"
import { dmMessagesCountAsMentions, resolveEffectiveNotificationMode } from "@in/server/modules/notifications/dialogNotificationSettings"

describe("notification decision", () => {
  test("global none + per-chat all notifies", () => {
    const mode = resolveEffectiveNotificationMode({
      globalMode: UserSettingsNotificationsMode.None,
      dialogNotificationSettings: {
        mode: DialogNotificationSettings_Mode.ALL,
      },
    })

    const decision = decideNotification({
      mode,
      isUrgentNudge: false,
      isNudge: false,
      isDM: false,
      isReplyToUser: false,
      isExplicitlyMentioned: false,
    })

    expect(decision.shouldNotify).toBe(true)
  })

  test("global all + per-chat none suppresses", () => {
    const mode = resolveEffectiveNotificationMode({
      globalMode: UserSettingsNotificationsMode.All,
      dialogNotificationSettings: {
        mode: DialogNotificationSettings_Mode.NONE,
      },
    })

    const decision = decideNotification({
      mode,
      isUrgentNudge: false,
      isNudge: false,
      isDM: true,
      isReplyToUser: false,
      isExplicitlyMentioned: false,
    })

    expect(decision.shouldNotify).toBe(false)
  })

  test("per-chat mentions in a DM notifies for mentions, replies and nudges, not for every message", () => {
    const dialogNotificationSettings = { mode: DialogNotificationSettings_Mode.MENTIONS }
    const inDM = (message: { isExplicitlyMentioned?: boolean; isReplyToUser?: boolean; isNudge?: boolean }) =>
      [UserSettingsNotificationsMode.All, UserSettingsNotificationsMode.OnlyMentions].map((globalMode) =>
        decideNotification({
          mode: resolveEffectiveNotificationMode({ globalMode, dialogNotificationSettings }),
          isUrgentNudge: false,
          isNudge: false,
          isDM: dmMessagesCountAsMentions(dialogNotificationSettings),
          isReplyToUser: false,
          isExplicitlyMentioned: false,
          ...message,
        }).shouldNotify,
      )

    expect(inDM({})).toEqual([false, false])
    expect(inDM({ isExplicitlyMentioned: true })).toEqual([true, true])
    expect(inDM({ isReplyToUser: true })).toEqual([true, true])
    expect(inDM({ isNudge: true })).toEqual([true, true])
    // The global "Any message to you" still counts every DM message.
    expect(dmMessagesCountAsMentions(undefined)).toBe(true)
  })

  test("global only mentions without per-chat setting suppresses unmentioned DM", () => {
    const decision = decideNotification({
      mode: UserSettingsNotificationsMode.OnlyMentions,
      isUrgentNudge: false,
      isNudge: false,
      isDM: true,
      isReplyToUser: false,
      isExplicitlyMentioned: false,
    })

    expect(decision.shouldNotify).toBe(false)
  })

  test("mentions mode notifies explicit mentions in threads", () => {
    const decision = decideNotification({
      mode: UserSettingsNotificationsMode.Mentions,
      isUrgentNudge: false,
      isNudge: false,
      isDM: false,
      isReplyToUser: false,
      isExplicitlyMentioned: true,
    })

    expect(decision.shouldNotify).toBe(true)
    expect(decision.needsExplicitMacNotification).toBe(true)
  })

  test("mentions mode notifies reply-context in threads", () => {
    const decision = decideNotification({
      mode: UserSettingsNotificationsMode.Mentions,
      isUrgentNudge: false,
      isNudge: false,
      isDM: false,
      isReplyToUser: true,
      isExplicitlyMentioned: false,
    })

    expect(decision.shouldNotify).toBe(true)
    expect(decision.needsExplicitMacNotification).toBe(true)
  })

  test("only mentions ignores direct replies and reply-thread activity", () => {
    const reply = decideNotification({
      mode: UserSettingsNotificationsMode.OnlyMentions,
      isUrgentNudge: false,
      isNudge: false,
      isDM: false,
      isReplyToUser: true,
      isExplicitlyMentioned: false,
    })
    expect(reply.shouldNotify).toBe(false)

    const mentionedReply = decideNotification({
      mode: UserSettingsNotificationsMode.OnlyMentions,
      isUrgentNudge: false,
      isNudge: false,
      isDM: false,
      isReplyToUser: true,
      isExplicitlyMentioned: true,
    })
    expect(mentionedReply.shouldNotify).toBe(true)

    const nudge = decideNotification({
      mode: UserSettingsNotificationsMode.OnlyMentions,
      isUrgentNudge: false,
      isNudge: true,
      isDM: false,
      isReplyToUser: false,
      isExplicitlyMentioned: false,
    })
    expect(nudge.shouldNotify).toBe(true)
  })

  test("urgent nudge bypasses none mode through the standard message update", () => {
    const decision = decideNotification({
      mode: UserSettingsNotificationsMode.None,
      isUrgentNudge: true,
      isNudge: true,
      isDM: false,
      isReplyToUser: false,
      isExplicitlyMentioned: false,
    })

    expect(decision.shouldNotify).toBe(true)
    expect(decision.needsExplicitMacNotification).toBe(false)
  })

  test("all mode sends standard notification without explicit mac reason", () => {
    const decision = decideNotification({
      mode: UserSettingsNotificationsMode.All,
      isUrgentNudge: false,
      isNudge: false,
      isDM: false,
      isReplyToUser: false,
      isExplicitlyMentioned: false,
    })

    expect(decision.shouldNotify).toBe(true)
    expect(decision.needsExplicitMacNotification).toBe(false)
  })

  test("legacy important only behaves like messages to you", () => {
    const dm = decideNotification({
      mode: UserSettingsNotificationsMode.ImportantOnly,
      isUrgentNudge: false,
      isNudge: false,
      isDM: true,
      isReplyToUser: false,
      isExplicitlyMentioned: false,
    })

    expect(dm.shouldNotify).toBe(true)
    expect(dm.needsExplicitMacNotification).toBe(true)

    const threadReply = decideNotification({
      mode: UserSettingsNotificationsMode.ImportantOnly,
      isUrgentNudge: false,
      isNudge: false,
      isDM: false,
      isReplyToUser: true,
      isExplicitlyMentioned: false,
    })

    expect(threadReply.shouldNotify).toBe(true)
    expect(threadReply.needsExplicitMacNotification).toBe(true)
  })

  test("unspecified per-chat mode falls back to global mode", () => {
    const mode = resolveEffectiveNotificationMode({
      globalMode: UserSettingsNotificationsMode.Mentions,
      dialogNotificationSettings: {
        mode: DialogNotificationSettings_Mode.UNSPECIFIED,
      },
    })

    expect(mode).toBe(UserSettingsNotificationsMode.Mentions)
  })
})
