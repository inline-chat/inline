import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test"
import { eq } from "drizzle-orm"
import type { NightSchedule, Update } from "@inline-chat/protocol/core"
import { setupTestLifecycle, testUtils } from "@in/server/__tests__/setup"
import { db } from "@in/server/db"
import { SessionsModel } from "@in/server/db/models/sessions"
import { dialogs, messages, users } from "@in/server/db/schema"
import * as apn from "@in/server/libs/apn"
import { applicationBackgroundWork } from "@in/server/lifecycle/backgroundWork"
import { internalMessaging } from "@in/server/modules/internalMessaging/service"
import { getUserSettingsHandler } from "@in/server/realtime/handlers/user.getUserSettings"
import { updateUserSettingsHandler } from "@in/server/realtime/handlers/user.updateUserSettings"
import { endZenHandler, renewZenHandler, startZenHandler } from "@in/server/realtime/handlers/user.zen"
import { RealtimeUpdates } from "@in/server/realtime/message"
import { sendPushNotificationToUser } from "./sendToUser"

type Sent = { kind: string; badge?: number; sound?: string; level?: string }

const minuteOfDay = (date: Date) => date.getUTCHours() * 60 + date.getUTCMinutes()
const inMinutes = (minutes: number) => new Date(Date.now() + minutes * 60_000)

describe("Zen and the night schedule", () => {
  setupTestLifecycle()

  /** The broker's expiring values; undefined answers stand for a broker that is down. */
  let broker: Map<string, { value: string; expiresAt: number }> | undefined
  let restores: (() => void)[] = []
  beforeEach(() => {
    const values = (broker = new Map<string, { value: string; expiresAt: number }>())
    const command = spyOn(internalMessaging, "sendCommand").mockImplementation(async (name, args) => {
      if (!broker) return undefined
      const key = args[0] ?? ""
      const current = values.get(key)
      const live = current && current.expiresAt > Date.now() ? current : undefined
      if (name === "GET") return live?.value ?? null
      if (name === "DEL") return values.delete(key) && live ? 1 : 0
      if (name === "SET") {
        if (args.includes("XX") && !live) return null
        values.set(key, { value: args[1] ?? "", expiresAt: Date.now() + Number(args[3]) * 1_000 })
        return "OK"
      }
      return undefined
    })
    restores = [() => command.mockRestore()]
  })
  afterEach(() => restores.forEach((restore) => restore()))

  /** A person with an iPhone and one unread direct chat: what reaches the phone, and their other devices. */
  const person = async () => {
    const sent: Sent[] = []
    const updates: Update[] = []
    const provider = {
      send: async (notification: unknown) => {
        const { aps, kind } = JSON.parse(JSON.stringify(notification)) as {
          aps: { badge?: number; sound?: string; "interruption-level"?: string }
          kind?: string
        }
        sent.push({ kind: kind ?? "message", badge: aps.badge, sound: aps.sound, level: aps["interruption-level"] })
        return { sent: [{}], failed: [] }
      },
    }
    const apns = spyOn(apn, "getApnProvider")
      .mockReturnValue(provider as unknown as ReturnType<typeof apn.getApnProvider>)
    const push = spyOn(RealtimeUpdates, "pushToUser").mockImplementation(async (_userId, batch) => {
      updates.push(...batch)
    })
    restores.push(() => apns.mockRestore(), () => push.mockRestore())

    const me = await testUtils.createUser(`zen-${crypto.randomUUID()}@example.test`)
    const other = await testUtils.createUser(`zen-${crypto.randomUUID()}@example.test`)
    await db.update(users).set({ timeZone: "UTC" }).where(eq(users.id, me.id))
    const { session } = await testUtils.createSessionForUser(me.id, { clientType: "ios" })
    await SessionsModel.updatePushNotificationDetails(session.id, { applePushToken: `token-${session.id}` })
    const chat = await testUtils.createPrivateChat(me, other)
    if (!chat) throw new Error("Missing chat")
    await db.insert(messages).values({ chatId: chat.id, messageId: 1, fromId: other.id })
    await db.insert(dialogs).values({ userId: me.id, chatId: chat.id, peerUserId: other.id, readInboxMaxId: 0 })

    const context = {
      userId: me.id, sessionId: session.id, connectionId: "zen", sendRaw: () => {}, sendRpcReply: () => {},
    }
    const settle = async <T>(work: Promise<T>) => {
      const result = await work
      await applicationBackgroundWork.waitForIdle()
      return result
    }
    return {
      takePushes: () => sent.splice(0),
      /** The ends of Zen the other devices were told, in Unix seconds. */
      takeUpdates: () => updates.splice(0).flatMap(({ update }) =>
        update.oneofKind === "zen" ? [Number(update.zen.zen?.until)] : []),
      start: async (seconds: number) => Number((await settle(startZenHandler({ seconds }, context))).zen?.until),
      renew: async (seconds: number) => Number((await settle(renewZenHandler({ seconds }, context))).zen?.until),
      end: () => settle(endZenHandler(context)),
      read: () => getUserSettingsHandler({}, context),
      saveNights: (nightSchedule: NightSchedule) =>
        settle(updateUserSettingsHandler({ userSettings: { nightSchedule } }, context)),
      message: (extra: { isUrgentNudge?: boolean } = {}) =>
        settle(sendPushNotificationToUser({
          userId: me.id,
          payload: {
            kind: "send_message", senderUserId: other.id, senderDisplayName: "Sam", threadId: String(chat.id),
            title: "Sam", body: "Hello", isThread: false, messageId: "1", ...extra,
          },
        })),
      alert: () =>
        settle(sendPushNotificationToUser({
          userId: me.id,
          payload: { kind: "alert", senderUserId: other.id, threadId: "alert", title: "Invite", body: "Join" },
        })),
    }
  }

  const ringing = { kind: "message", badge: 1, sound: "default", level: undefined }

  test("only an urgent nudge gets through, and the phone's badge goes and returns", async () => {
    const me = await person()
    await me.message()
    expect(me.takePushes()).toEqual([ringing])

    const until = await me.start(600)
    expect(until).toBeGreaterThan(Date.now() / 1_000 + 590)
    expect(me.takePushes()).toEqual([{ kind: "badge", badge: 0, sound: undefined, level: undefined }])
    expect(me.takeUpdates()).toEqual([until])

    await me.message()
    await me.alert()
    expect(me.takePushes()).toEqual([])
    await me.message({ isUrgentNudge: true })
    expect(me.takePushes()).toEqual([{ kind: "message", badge: 0, sound: "default", level: "time-sensitive" }])

    await me.end()
    expect(me.takePushes()).toEqual([{ kind: "badge", badge: 1, sound: undefined, level: undefined }])
    expect(me.takeUpdates()).toEqual([0])
    await me.message()
    expect(me.takePushes()).toEqual([ringing])
  })

  test("renewing moves the end, and never turns Zen back on", async () => {
    const me = await person()
    expect(await me.renew(600)).toBe(0)
    expect(me.takeUpdates()).toEqual([])

    const first = await me.start(60)
    const second = await me.renew(600)
    expect(second).toBeGreaterThan(first)
    expect(me.takeUpdates()).toEqual([first, second])
    expect(Number((await me.read()).zen?.until)).toBe(second)

    await me.end()
    me.takeUpdates()
    expect(await me.renew(600)).toBe(0)
    expect(Number((await me.read()).zen?.until)).toBe(0)
    me.takePushes()

    // Ending it twice tells nobody again.
    await me.end()
    expect(me.takeUpdates()).toEqual([])
    expect(me.takePushes()).toEqual([])
  })

  test("a client that stops renewing lets it end", async () => {
    const me = await person()
    await me.start(1)
    me.takePushes()
    await Bun.sleep(1_100)
    await me.message()
    expect(me.takePushes()).toEqual([ringing])
    expect(await me.renew(600)).toBe(0)
  })

  test("refuses a length that is no length", async () => {
    const me = await person()
    for (const seconds of [0, -5, 24 * 60 * 60 + 1]) {
      await expect(me.start(seconds)).rejects.toMatchObject({ codeName: "BAD_REQUEST" })
    }
  })

  test("without the broker Zen can't start, and nothing is held back", async () => {
    const me = await person()
    broker = undefined
    await expect(me.start(600)).rejects.toMatchObject({ codeNumber: 503 })
    expect((await me.read()).zen).toBeUndefined()
    await me.message()
    expect(me.takePushes()).toEqual([ringing])
  })

  test("at night messages wait without sound, and an urgent nudge rings", async () => {
    const me = await person()
    const night = { enabled: true, startMinute: minuteOfDay(inMinutes(-60)), endMinute: minuteOfDay(inMinutes(60)) }
    await me.saveNights(night)
    expect((await me.read()).userSettings?.nightSchedule).toEqual(night)

    await me.message()
    expect(me.takePushes()).toEqual([{ kind: "message", badge: 1, sound: undefined, level: "passive" }])
    await me.alert()
    expect(me.takePushes()).toMatchObject([{ kind: "alert", sound: undefined, level: "passive" }])
    await me.message({ isUrgentNudge: true })
    expect(me.takePushes()).toEqual([{ kind: "message", badge: 1, sound: "default", level: "time-sensitive" }])

    await me.saveNights({ ...night, enabled: false })
    await me.message()
    expect(me.takePushes()).toEqual([ringing])
  })
})
