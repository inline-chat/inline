import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { eq } from "drizzle-orm"
import { NotificationSettings_Mode, type NotificationSettings } from "@inline-chat/protocol/core"
import { setupTestLifecycle, testUtils } from "@in/server/__tests__/setup"
import { db } from "@in/server/db"
import { SessionsModel } from "@in/server/db/models/sessions"
import { UserSettingsModel } from "@in/server/db/models/userSettings"
import { UserSettingsNotificationsMode } from "@in/server/db/models/userSettings/types"
import { dialogs, messages, userSettings, users } from "@in/server/db/schema"
import * as apn from "@in/server/libs/apn"
import { applicationBackgroundWork } from "@in/server/lifecycle/backgroundWork"
import { getUserSettingsHandler } from "@in/server/realtime/handlers/user.getUserSettings"
import { updateUserSettingsHandler } from "@in/server/realtime/handlers/user.updateUserSettings"
import { recomputeUserTimeZone } from "@in/server/modules/users/timeZoneSync"
import { sweepQuietChanges } from "./quietBadge"
import { sendPushNotificationToUser } from "./sendToUser"

type Sent = { badge?: number; kind: string }

const seconds = (date: Date) => Math.floor(date.getTime() / 1_000)
const inMinutes = (minutes: number) => new Date(Date.now() + minutes * 60_000)
const minuteOfDay = (date: Date) => date.getUTCHours() * 60 + date.getUTCMinutes()
/** Quiet hours around now: started an hour ago, ending in an hour. */
const nightNow = () => ({
  enabled: true, startMinute: minuteOfDay(inMinutes(-60)), endMinute: minuteOfDay(inMinutes(60)),
})

describe("quiet", () => {
  setupTestLifecycle()
  let restore = () => {}
  afterEach(() => restore())

  /** A person with an iPhone and one unread direct chat, and what Apple's push service gets for them. */
  const person = async () => {
    const sent: Sent[] = []
    const provider = {
      send: async (notification: unknown) => {
        const { aps, kind } = JSON.parse(JSON.stringify(notification)) as { aps: { badge?: number }; kind?: string }
        sent.push({ badge: aps.badge, kind: kind ?? "message" })
        return { sent: [{}], failed: [] }
      },
    }
    const spy = spyOn(apn, "getApnProvider")
      .mockReturnValue(provider as unknown as ReturnType<typeof apn.getApnProvider>)
    restore = () => spy.mockRestore()

    const me = await testUtils.createUser(`quiet-${crypto.randomUUID()}@example.test`)
    const other = await testUtils.createUser(`quiet-${crypto.randomUUID()}@example.test`)
    await db.update(users).set({ timeZone: "UTC" }).where(eq(users.id, me.id))
    const { session } = await testUtils.createSessionForUser(me.id, { clientType: "ios" })
    await SessionsModel.updatePushNotificationDetails(session.id, { applePushToken: `token-${session.id}` })
    const chat = await testUtils.createPrivateChat(me, other)
    if (!chat) throw new Error("Missing chat")
    await db.insert(messages).values({ chatId: chat.id, messageId: 1, fromId: other.id })
    await db.insert(dialogs).values({ userId: me.id, chatId: chat.id, peerUserId: other.id, readInboxMaxId: 0 })

    const context = {
      userId: me.id, sessionId: session.id, connectionId: "quiet", sendRaw: () => {}, sendRpcReply: () => {},
    }
    const settle = async <T>(work: Promise<T>) => {
      const result = await work
      await applicationBackgroundWork.waitForIdle()
      return result
    }
    return {
      id: me.id,
      take: () => sent.splice(0),
      save: (notificationSettings: NotificationSettings) =>
        settle(updateUserSettingsHandler({ userSettings: { notificationSettings } }, context)),
      read: async () => (await getUserSettingsHandler({}, context)).userSettings?.notificationSettings,
      message: (extra: { isUrgentNudge?: boolean } = {}) =>
        settle(sendPushNotificationToUser({
          userId: me.id,
          payload: {
            kind: "send_message", senderUserId: other.id, senderDisplayName: "Sam", threadId: String(chat.id),
            title: "Sam", body: "Hello", isThread: false, messageId: "1", ...extra,
          },
        })),
      sweep: (now?: Date) => settle(sweepQuietChanges(now)),
      changesAt: async () =>
        (await db.select().from(userSettings).where(eq(userSettings.userId, me.id)))[0]?.quietChangesAt ?? null,
      travel: async (timeZone: string) => {
        await SessionsModel.updateMetadata(session.id, me.id, { timezone: timeZone })
        return recomputeUserTimeZone(me.id, { reportingSessionId: session.id })
      },
    }
  }

  test("Zen holds back every push but an urgent nudge, and the phone's badge goes and returns", async () => {
    const me = await person()
    await me.message()
    expect(me.take()).toEqual([{ badge: 1, kind: "message" }])

    await me.save({ quietUntil: BigInt(seconds(inMinutes(20))) })
    expect(me.take()).toEqual([{ badge: 0, kind: "badge" }])

    await me.message()
    expect(me.take()).toEqual([])
    await me.message({ isUrgentNudge: true })
    expect(me.take()).toEqual([{ badge: 0, kind: "message" }])

    // The Mac moves the end ahead: nothing changes on the phone.
    await me.save({ quietUntil: BigInt(seconds(inMinutes(25))) })
    expect(me.take()).toEqual([])

    await me.save({ quietUntil: 0n })
    expect(me.take()).toEqual([{ badge: 1, kind: "badge" }])
    expect(await me.changesAt()).toBeNull()
    await me.message()
    expect(me.take()).toHaveLength(1)
  })

  test("the night has the same effect as Zen, and ending it early lasts until morning", async () => {
    const me = await person()
    const night = nightNow()
    await me.save({ quietHours: night })
    expect(me.take()).toEqual([{ badge: 0, kind: "badge" }])
    await me.message()
    expect(me.take()).toEqual([])
    await me.message({ isUrgentNudge: true })
    expect(me.take()).toHaveLength(1)

    await me.save({ quietHours: { ...night, skipUntil: BigInt(seconds(inMinutes(60))) } })
    expect(me.take()).toEqual([{ badge: 1, kind: "badge" }])
    await me.message()
    expect(me.take()).toHaveLength(1)
    // Tomorrow's night is next.
    expect((await me.changesAt())!.getTime()).toBeGreaterThan(inMinutes(20 * 60).getTime())
  })

  test("a Mac that went silent lets the phone's badge return by itself, once", async () => {
    const me = await person()
    const end = inMinutes(20)
    await me.save({ quietUntil: BigInt(seconds(end)) })
    me.take()
    expect(await me.changesAt()).toEqual(new Date(seconds(end) * 1_000))
    expect(await me.sweep()).toBe(0)

    const after = new Date(end.getTime() + 1_000)
    const both = await Promise.all([me.sweep(after), me.sweep(after)])
    expect(both[0]! + both[1]!).toBe(1)
    expect(me.take()).toHaveLength(1)
    expect(await me.changesAt()).toBeNull()
  })

  test("saving only Zen or the night keeps the mode and sound, and other saves keep both", async () => {
    const me = await person()
    await me.save({ mode: NotificationSettings_Mode.MENTIONS, silent: true, reactions: false })
    const until = BigInt(seconds(inMinutes(20)))
    await me.save({ quietUntil: until })
    await me.save({ quietHours: { enabled: false, startMinute: 1_320, endMinute: 480 } })
    expect(await me.read()).toMatchObject({
      mode: NotificationSettings_Mode.MENTIONS, silent: true, reactions: false, quietUntil: until,
      quietHours: { enabled: false, startMinute: 1_320, endMinute: 480 },
    })

    // An older app knows neither.
    await me.save({ mode: NotificationSettings_Mode.ALL, silent: false })
    expect(await me.read()).toMatchObject({
      mode: NotificationSettings_Mode.ALL, silent: false, quietUntil: until, quietHours: { startMinute: 1_320 },
    })
    expect((await UserSettingsModel.getGeneral(me.id))?.notifications.mode).toBe(UserSettingsNotificationsMode.All)
  })

  test("a new time zone moves the night", async () => {
    const me = await person()
    await me.save({ quietHours: nightNow() })
    me.take()
    await me.travel("Asia/Tokyo")
    // The night is over there; the next sweep gives the phone its badge back.
    expect(await me.sweep()).toBe(1)
    expect((await me.changesAt())!.getTime()).toBeGreaterThan(Date.now())
  })
})
