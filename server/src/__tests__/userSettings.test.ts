import { describe, test, expect, beforeAll, afterAll } from "bun:test"
import { setupTestDatabase, teardownTestDatabase, testUtils } from "./setup"
import { getUserSettingsHandler } from "@in/server/realtime/handlers/user.getUserSettings"
import { updateUserSettingsHandler } from "@in/server/realtime/handlers/user.updateUserSettings"
import { REACTION_NOTIFICATIONS_DEFAULT, UserSettingsNotificationsMode } from "@in/server/db/models/userSettings/types"
import { UserSettingsModel } from "@in/server/db/models/userSettings/userSettings"
import { NotificationSettings_Mode, PrivacyRule_Audience } from "@inline-chat/protocol/core"
import { db } from "@in/server/db"
import { users } from "@in/server/db/schema"
import { UpdateBucket, updates } from "@in/server/db/schema/updates"
import { Sync } from "@in/server/modules/updates/sync"
import { eq } from "drizzle-orm"
import { clearUserSettingsCache } from "@in/server/modules/cache/userSettings"

describe("User Settings RPC", () => {
  let userId: number

  beforeAll(async () => {
    await setupTestDatabase()
    const user = await testUtils.createUser()
    userId = user!.id
  })

  afterAll(async () => {
    await teardownTestDatabase()
  })

  test("getUserSettings returns the defaults for a new user", async () => {
    const context = {
      userId,
      sessionId: 1,
      connectionId: "test",
      sendRaw: () => {},
      sendRpcReply: () => {},
    }

    const result = await getUserSettingsHandler({}, context)

    expect(result.userSettings).toBeDefined()
    expect(result.userSettings?.notificationSettings).toEqual({
      mode: NotificationSettings_Mode.ALL,
      silent: false,
      disableDmNotifications: false,
      reactions: REACTION_NOTIFICATIONS_DEFAULT,
    })
    expect(result.userSettings?.privacySettings?.shareTimeZone).toBe(true)
    expect(result.userSettings?.privacySettings?.appearInGlobalSearch).toBe(true)
    expect(result.userSettings?.composeSettings?.replacePastedLinksWithTitles).toBe(false)
    expect(result.userSettings?.privacySettings?.transcribeVoiceMessages).toBe(true)
  })

  test("reaction notifications follow the default until the switch is used, then keep the choice", async () => {
    const user = await testUtils.createUser("reaction-default@example.com")
    const context = {
      userId: user.id, sessionId: 301, connectionId: "reactions-ios",
      sendRaw: () => {}, sendRpcReply: () => {},
    }
    const reactions = async () =>
      (await getUserSettingsHandler({}, context)).userSettings?.notificationSettings?.reactions
    const save = (silent: boolean, reactions?: boolean) =>
      updateUserSettingsHandler(
        { userSettings: { notificationSettings: { mode: NotificationSettings_Mode.ALL, silent, reactions } } }, context,
      )

    await save(true)
    expect(await reactions()).toBe(REACTION_NOTIFICATIONS_DEFAULT)
    expect((await UserSettingsModel.getGeneral(user.id))?.notifications.reactionsChoice).toBeUndefined()

    await save(true, false)
    await save(false)
    expect(await reactions()).toBe(false)
  })

  test("voice transcription opt-out survives a save from a client that does not know it", async () => {
    const voiceUser = await testUtils.createUser("voice-optout@example.com")
    const context = {
      userId: voiceUser.id, sessionId: 201, connectionId: "voice-ios",
      sendRaw: () => {}, sendRpcReply: () => {},
    }
    await updateUserSettingsHandler(
      { userSettings: { privacySettings: { transcribeVoiceMessages: false } } }, context,
    )
    // An older client resends the privacy fields it knows, without field 5.
    await updateUserSettingsHandler(
      { userSettings: { privacySettings: { shareTimeZone: true, appearInGlobalSearch: false } } },
      { ...context, sessionId: 202, connectionId: "voice-old-mac" },
    )
    const result = await getUserSettingsHandler({}, { ...context, sessionId: 203, connectionId: "voice-new-mac" })
    expect(result.userSettings?.privacySettings?.transcribeVoiceMessages).toBe(false)
    expect(result.userSettings?.privacySettings?.appearInGlobalSearch).toBe(false)

    await updateUserSettingsHandler(
      { userSettings: { privacySettings: { transcribeVoiceMessages: true } } }, context,
    )
    const restored = await getUserSettingsHandler({}, context)
    expect(restored.userSettings?.privacySettings?.transcribeVoiceMessages).toBe(true)
  })

  test("gesture settings persist, merge with older clients, and reach other sessions", async () => {
    const gestureUser = await testUtils.createUser("gesture-sync@example.com")
    const context = {
      userId: gestureUser.id, sessionId: 101, connectionId: "gestures-ios",
      sendRaw: () => {}, sendRpcReply: () => {},
    }
    const gestures = {
      doubleTapAction: "reply", holdAction: "toggleHeart", swipeToReplyDirection: "leftToRight",
    }
    const mutation = await updateUserSettingsHandler(
      { userSettings: { messageGestureSettings: gestures } }, context,
    )
    const projected = mutation.updates.find(update => update.update.oneofKind === "updateUserSettings")
    if (projected?.update.oneofKind !== "updateUserSettings") throw new Error("Missing user settings update")
    expect(projected.update.updateUserSettings.settings?.messageGestureSettings).toEqual(gestures)
    await updateUserSettingsHandler(
      { userSettings: { composeSettings: { replacePastedLinksWithTitles: true } } }, context,
    )
    await updateUserSettingsHandler(
      { userSettings: { messageGestureSettings: { doubleTapAction: "none" } } }, context,
    )
    const otherDevice = await getUserSettingsHandler({}, { ...context, sessionId: 102, connectionId: "gestures-mac" })
    expect(otherDevice.userSettings?.messageGestureSettings).toEqual({ ...gestures, doubleTapAction: "none" })
    expect(otherDevice.userSettings?.composeSettings?.replacePastedLinksWithTitles).toBe(true)
  })

  test("updates compose settings without changing other settings", async () => {
    const context = {
      userId,
      sessionId: 1,
      connectionId: "test",
      sendRaw: () => {},
      sendRpcReply: () => {},
    }

    await updateUserSettingsHandler(
      {
        userSettings: {
          composeSettings: {
            replacePastedLinksWithTitles: true,
          },
        },
      },
      context,
    )

    const result = await getUserSettingsHandler({}, context)
    expect(result.userSettings?.composeSettings?.replacePastedLinksWithTitles).toBe(true)
    expect(result.userSettings?.privacySettings?.shareTimeZone).toBe(true)
  })

  test("updates privacy settings and their user-row projections", async () => {
    const context = {
      userId,
      sessionId: 1,
      connectionId: "test",
      sendRaw: () => {},
      sendRpcReply: () => {},
    }

    await updateUserSettingsHandler(
      {
        userSettings: {
          privacySettings: {
            shareTimeZone: false,
            appearInGlobalSearch: false,
          },
        },
      },
      context,
    )

    const result = await getUserSettingsHandler({}, context)
    expect(result.userSettings?.privacySettings?.shareTimeZone).toBe(false)
    expect(result.userSettings?.privacySettings?.appearInGlobalSearch).toBe(false)

    const [user] = await db
      .select({
        shareTimeZone: users.shareTimeZone,
        appearInGlobalSearch: users.appearInGlobalSearch,
      })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1)
    expect(user).toEqual({ shareTimeZone: false, appearInGlobalSearch: false })
  })

  test("time zone rule round-trips and survives saves from older clients", async () => {
    const ruleUser = await testUtils.createUser("time-zone-rule@example.com")
    const context = {
      userId: ruleUser.id, sessionId: 201, connectionId: "rule", sendRaw: () => {}, sendRpcReply: () => {},
    }
    const userTarget = (id: number) => ({ target: { oneofKind: "userId" as const, userId: BigInt(id) } })
    const readRow = async () =>
      (await db.select({ shareTimeZone: users.shareTimeZone }).from(users).where(eq(users.id, ruleUser.id)))[0]

    await updateUserSettingsHandler(
      {
        userSettings: {
          privacySettings: {
            timeZone: { audience: PrivacyRule_Audience.NOBODY, alwaysShare: [userTarget(42)], neverShare: [] },
          },
        },
      },
      context,
    )
    let privacy = (await getUserSettingsHandler({}, context)).userSettings?.privacySettings
    expect(privacy?.shareTimeZone).toBe(false)
    expect(privacy?.appearInGlobalSearch).toBe(true)
    expect(privacy?.timeZone?.alwaysShare).toEqual([userTarget(42)])
    expect(await readRow()).toEqual({ shareTimeZone: false })

    // An older client resends its unchanged flag while toggling another setting.
    await updateUserSettingsHandler(
      { userSettings: { privacySettings: { shareTimeZone: false, appearInGlobalSearch: false } } },
      context,
    )
    privacy = (await getUserSettingsHandler({}, context)).userSettings?.privacySettings
    expect(privacy?.timeZone?.audience).toBe(PrivacyRule_Audience.NOBODY)
    expect(privacy?.timeZone?.alwaysShare).toEqual([userTarget(42)])

    // Turning the flag on opens it to everyone; an exclusion keeps the row non-public.
    await updateUserSettingsHandler(
      {
        userSettings: {
          privacySettings: {
            timeZone: { audience: PrivacyRule_Audience.EVERYONE, alwaysShare: [], neverShare: [userTarget(7)] },
          },
        },
      },
      context,
    )
    privacy = (await getUserSettingsHandler({}, context)).userSettings?.privacySettings
    expect(privacy?.shareTimeZone).toBe(true)
    expect(await readRow()).toEqual({ shareTimeZone: false })
  })

  test("merges concurrent partial updates instead of losing a field", async () => {
    await UserSettingsModel.updateGeneral(userId, {
      notifications: { mode: UserSettingsNotificationsMode.All, silent: false, disableDmNotifications: false },
      privacy: { shareTimeZone: true, appearInGlobalSearch: true },
      compose: { replacePastedLinksWithTitles: false },
    })
    clearUserSettingsCache()

    const makeContext = (sessionId: number) => ({
      userId,
      sessionId,
      connectionId: `settings-race-${sessionId}`,
      sendRaw: () => {},
      sendRpcReply: () => {},
    })

    await Promise.all([
      updateUserSettingsHandler(
        { userSettings: { composeSettings: { replacePastedLinksWithTitles: true } } },
        makeContext(11),
      ),
      updateUserSettingsHandler(
        { userSettings: { privacySettings: { shareTimeZone: false } } },
        makeContext(12),
      ),
    ])

    const stored = await UserSettingsModel.getGeneral(userId)
    expect(stored?.compose.replacePastedLinksWithTitles).toBe(true)
    expect(stored?.privacy.shareTimeZone).toBe(false)
    expect(stored?.privacy.appearInGlobalSearch).toBe(true)
  })

  test("sequences concurrent full-payload projections in the user bucket", async () => {
    await UserSettingsModel.updateGeneral(userId, {
      notifications: { mode: UserSettingsNotificationsMode.All, silent: false, disableDmNotifications: false },
      privacy: { shareTimeZone: true, appearInGlobalSearch: true },
      compose: { replacePastedLinksWithTitles: false },
    })
    clearUserSettingsCache()

    const makeContext = (sessionId: number) => ({
      userId,
      sessionId,
      connectionId: `settings-projection-${sessionId}`,
      sendRaw: () => {},
      sendRpcReply: () => {},
    })

    const results = await Promise.all([
      updateUserSettingsHandler(
        { userSettings: { composeSettings: { replacePastedLinksWithTitles: true } } },
        makeContext(21),
      ),
      updateUserSettingsHandler(
        { userSettings: { privacySettings: { shareTimeZone: false } } },
        makeContext(22),
      ),
    ])

    const projected = results.flatMap((result) => result.updates)
    expect(projected).toHaveLength(2)
    expect(projected.every((update) => update.seq !== undefined && update.seq > 0)).toBe(true)
    const sequences = projected.map((update) => update.seq!).sort((a, b) => a - b)
    expect(sequences[1]).toBe(sequences[0]! + 1)
    expect(projected.every((update) => update.date !== undefined && update.date > 0n)).toBe(true)

    const durableRows = (await db.select().from(updates).where(eq(updates.entityId, userId))).filter(
      (row) => row.bucket === UpdateBucket.User && sequences.includes(row.seq),
    )
    const durableProjection = Sync.inflateUserUpdates(durableRows)
    expect(durableProjection.map((update) => update.seq).sort((a, b) => a! - b!)).toEqual(sequences)
    expect(durableProjection.every((update) => update.update.oneofKind === "updateUserSettings")).toBe(true)
  })

  test("updateUserSettings should save and return settings", async () => {
    const context = {
      userId,
      sessionId: 1,
      connectionId: "test",
      sendRaw: () => {},
      sendRpcReply: () => {},
    }

    const updateInput = {
      userSettings: {
        notificationSettings: {
          mode: NotificationSettings_Mode.MENTIONS,
          silent: true,
        },
      },
    }

    const updateResult = await updateUserSettingsHandler(updateInput, context)

    expect(updateResult.updates).toHaveLength(1)
    expect(updateResult.updates[0]?.update.oneofKind).toBe("updateUserSettings")

    // Now get the settings and verify they were saved
    const getResult = await getUserSettingsHandler({}, context)

    expect(getResult.userSettings?.notificationSettings?.mode).toBe(NotificationSettings_Mode.MENTIONS)
    expect(getResult.userSettings?.notificationSettings?.silent).toBe(true)
  })

  test("updateUserSettings should map legacy disable DM to only-mentions", async () => {
    const context = {
      userId,
      sessionId: 1,
      connectionId: "test",
      sendRaw: () => {},
      sendRpcReply: () => {},
    }

    const updateInput = {
      userSettings: {
        notificationSettings: {
          mode: NotificationSettings_Mode.MENTIONS,
          disableDmNotifications: true,
        },
      },
    }

    await updateUserSettingsHandler(updateInput, context)

    const stored = await UserSettingsModel.getGeneral(userId)
    expect(stored?.notifications.mode).toBe(UserSettingsNotificationsMode.OnlyMentions)
    expect(stored?.notifications.disableDmNotifications).toBe(true)

    const getResult = await getUserSettingsHandler({}, context)
    expect(getResult.userSettings?.notificationSettings?.mode).toBe(NotificationSettings_Mode.MENTIONS)
    expect(getResult.userSettings?.notificationSettings?.disableDmNotifications).toBe(true)
  })

  test("updateUserSettings should accept only-mentions mode and downlevel on read", async () => {
    const context = {
      userId,
      sessionId: 1,
      connectionId: "test",
      sendRaw: () => {},
      sendRpcReply: () => {},
    }

    const updateInput = {
      userSettings: {
        notificationSettings: {
          mode: NotificationSettings_Mode.ONLY_MENTIONS,
        },
      },
    }

    await updateUserSettingsHandler(updateInput, context)

    const stored = await UserSettingsModel.getGeneral(userId)
    expect(stored?.notifications.mode).toBe(UserSettingsNotificationsMode.OnlyMentions)
    expect(stored?.notifications.disableDmNotifications).toBe(true)

    const getResult = await getUserSettingsHandler({}, context)
    expect(getResult.userSettings?.notificationSettings?.mode).toBe(NotificationSettings_Mode.MENTIONS)
    expect(getResult.userSettings?.notificationSettings?.disableDmNotifications).toBe(true)
  })

  test("updateUserSettings should map legacy important-only to mentions", async () => {
    const context = {
      userId,
      sessionId: 1,
      connectionId: "test",
      sendRaw: () => {},
      sendRpcReply: () => {},
    }

    const updateInput = {
      userSettings: {
        notificationSettings: {
          mode: NotificationSettings_Mode.IMPORTANT_ONLY,
          disableDmNotifications: true,
        },
      },
    }

    await updateUserSettingsHandler(updateInput, context)

    const stored = await UserSettingsModel.getGeneral(userId)
    expect(stored?.notifications.mode).toBe(UserSettingsNotificationsMode.Mentions)
    expect(stored?.notifications.disableDmNotifications).toBe(false)

    const getResult = await getUserSettingsHandler({}, context)
    expect(getResult.userSettings?.notificationSettings?.mode).toBe(NotificationSettings_Mode.MENTIONS)
    expect(getResult.userSettings?.notificationSettings?.disableDmNotifications).toBe(false)
  })
})
