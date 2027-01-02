import { afterEach, beforeEach, expect, spyOn, test } from "bun:test"
import { eq } from "drizzle-orm"
import { fakeBrowser } from "@in/server/__tests__/browserPush"
import { setupTestLifecycle, testUtils } from "@in/server/__tests__/setup"
import { db, schema } from "@in/server/db"
import { SessionsModel } from "@in/server/db/models/sessions"
import { applicationBackgroundWork } from "@in/server/lifecycle/backgroundWork"
import { connectionDirectory } from "@in/server/modules/internalMessaging/directory"
import * as appBadge from "@in/server/modules/notifications/appBadge"
import { Notifications } from "@in/server/modules/notifications/notifications"
import { notifyAuthorOfReaction } from "@in/server/modules/notifications/reactionNotification"
import type { PushToUserPayload } from "@in/server/modules/notifications/sendToUser"
import { Log } from "@in/server/utils/log"
import { connectionManager } from "@in/server/ws/connections"

setupTestLifecycle()

const requests: { url: string; body: Uint8Array }[] = []
let answer: () => Response | Promise<Response> = () => new Response(null, { status: 201 })
const realFetch = globalThis.fetch
beforeEach(() => {
  requests.length = 0
  answer = () => new Response(null, { status: 201 })
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    requests.push({ url, body: init.body as Uint8Array })
    return answer()
  }) as unknown as typeof fetch
})
afterEach(() => { globalThis.fetch = realFetch })

const message = (change: Partial<Extract<PushToUserPayload, { kind: "send_message" }>> = {}): PushToUserPayload => ({
  kind: "send_message", senderUserId: 1, threadId: "chat_7", messageId: "19", title: "Ann", body: "secret text", ...change,
})

const personWithBrowser = async (email: string) => {
  const user = await testUtils.createUser(email)
  const { session } = await testUtils.createSessionForUser(user.id, { clientType: "web" })
  const browser = fakeBrowser()
  await browser.register(session.id)
  const send = async (payload: PushToUserPayload) => {
    requests.length = 0
    await Notifications.sendToUser({ userId: user.id, payload })
    await applicationBackgroundWork.waitForIdle()
    return requests.map(({ body }) => JSON.parse(browser.read(body)) as Record<string, unknown>)
  }
  const registered = async () => (await SessionsModel.getValidPushSessionsByUserId(user.id)).length === 1
  return { user, session, browser, send, registered }
}

test("a browser gets the text of a new message", async () => {
  const { user, browser, send } = await personWithBrowser("web-push-message@example.test")
  const text = { v: 1, userId: String(user.id), kind: "message", chatId: "7", messageId: "19", title: "Ann", body: "secret text", silent: false, urgent: false }
  expect(await send(message())).toEqual([text])
  expect(requests[0]!.url).toBe(browser.subscription.endpoint)
  expect(Buffer.from(requests[0]!.body).includes("secret text")).toBe(false)
  expect(await send(message({ isUrgentNudge: true }))).toEqual([{ ...text, urgent: true }])
})

test("a browser hears of a reaction to the person's message", async () => {
  const { user, browser } = await personWithBrowser("web-push-reaction@example.test")
  const other = await testUtils.createUser("web-push-reactor@example.test")
  await db.update(schema.users).set({ firstName: "Bo" }).where(eq(schema.users.id, other.id))
  const chat = (await testUtils.createPrivateChat(user, other))!
  await testUtils.createTestMessage({ chatId: chat.id, messageId: 1, fromId: user.id, text: "ship it" })
  await notifyAuthorOfReaction({
    chat, messageId: 1, reactorUserId: other.id, emoji: "👍", updateGroup: { type: "dmUsers", userIds: [user.id, other.id] },
  })
  await applicationBackgroundWork.waitForIdle()
  expect(requests.map(({ body }) => JSON.parse(browser.read(body)) as unknown)).toEqual([{
    v: 1, userId: String(user.id), kind: "reaction", chatId: String(chat.id), messageId: "1",
    title: "Bo", body: 'Reacted 👍 to "ship it"', silent: false, urgent: false,
  }])
})

test("nothing else is sent to a browser", async () => {
  const { user, send } = await personWithBrowser("web-push-others@example.test")
  const badge = spyOn(appBadge, "getAppBadgeCount")
  try {
    for (const payload of [
      { kind: "alert", senderUserId: user.id, threadId: "chat_7", chatId: 7, title: "Added", body: "You were added" },
      { kind: "messages_read", threadId: "chat_7", readUpToMessageId: "19" },
      { kind: "message_deleted", threadId: "chat_7", messageIds: ["19"] },
    ] satisfies PushToUserPayload[]) expect(await send(payload)).toEqual([])
    // Only an iPhone has a badge to count for.
    expect(badge).not.toHaveBeenCalled()
  } finally { badge.mockRestore() }
})

test("a long title and text still fit", async () => {
  const { send } = await personWithBrowser("web-push-long@example.test")
  for (const character of ["a", "\"", "€", "👩‍👩‍👧‍👦", "\u0001"]) {
    const [text] = await send(message({ title: character.repeat(5_000), body: character.repeat(5_000) }))
    expect([character, String(text?.["body"]).endsWith("…")]).toEqual([character, true])
  }
})

test("a browser with an open connection is left alone, other browsers are not", async () => {
  const { user, session, send } = await personWithBrowser("web-push-connected@example.test")
  const connection = (sessionId: number) => ({
    bootId: "boot", connectionId: "connection", userId: user.id, sessionId, clientType: "web", isBot: false, expiresAt: Date.now() + 45_000,
  })
  const list = spyOn(connectionDirectory, "list")
  const local = spyOn(connectionManager, "getConnectionBySession")
  try {
    list.mockResolvedValue({ status: "available", complete: true, connections: [connection(session.id)] })
    expect(await send(message())).toEqual([])
    list.mockResolvedValue({ status: "available", complete: true, connections: [connection(session.id + 1)] })
    expect(await send(message())).toHaveLength(1)
    // No answer: a second notification for the chat replaces the first, a missing one is lost.
    list.mockResolvedValue({ status: "unavailable" })
    expect(await send(message())).toHaveLength(1)
    list.mockRejectedValue(new Error("synthetic"))
    expect(await send(message())).toHaveLength(1)
    // This server knows its own connections without asking.
    local.mockImplementation((userId, sessionId) =>
      userId === user.id && sessionId === session.id ? ({} as ReturnType<typeof connectionManager.getConnectionBySession>) : undefined)
    expect(await send(message())).toEqual([])
  } finally {
    list.mockRestore()
    local.mockRestore()
  }
})

test("a subscription the push service has ended is removed, any other failure keeps it", async () => {
  const { session, browser, send, registered } = await personWithBrowser("web-push-ended@example.test")
  for (const status of [400, 401, 403, 413, 429, 500]) {
    answer = () => new Response("no", { status })
    await send(message())
    expect([status, await registered()]).toEqual([status, true])
  }
  answer = () => Promise.reject(new Error("synthetic"))
  await send(message())
  expect(await registered()).toBe(true)
  for (const status of [404, 410]) {
    await browser.register(session.id)
    answer = () => new Response("gone", { status })
    await send(message())
    expect([status, await registered()]).toEqual([status, false])
  }
})

test("a subscription made while the old one was being refused is kept", async () => {
  const { user, session, send } = await personWithBrowser("web-push-renewed@example.test")
  const renewed = fakeBrowser("https://fcm.googleapis.com/fcm/send/renewed")
  answer = async () => {
    await renewed.register(session.id)
    return new Response("gone", { status: 410 })
  }
  await send(message())
  expect((await SessionsModel.getValidPushSessionsByUserId(user.id)).map((row) => row.applePushToken)).toEqual([renewed.token])
})

test("a stored address outside the known push services is not called", async () => {
  const { session, send } = await personWithBrowser("web-push-address@example.test")
  await fakeBrowser("https://internal.example.com/secret-path").register(session.id)
  await send(message())
  expect(requests).toEqual([])
})

test("the logs name the push service and nothing of the address, the keys or the text", async () => {
  const { browser, send } = await personWithBrowser("web-push-logs@example.test")
  const lines: unknown[] = []
  const spies = (["debug", "info", "warn", "error"] as const).map((level) =>
    spyOn(Log.prototype, level).mockImplementation((...args: unknown[]) => { lines.push(...args) }))
  try {
    // Bun's own network error carries the whole address.
    const { endpoint } = browser.subscription
    answer = () => Promise.reject(Object.assign(new TypeError(`Unable to connect to ${endpoint}`), { path: endpoint }))
    await send(message())
    for (const status of [201, 403, 500, 410]) {
      answer = () => new Response(endpoint, { status })
      await send(message())
    }
  } finally { for (const spy of spies) spy.mockRestore() }
  const written = Bun.inspect(lines, { depth: 10 })
  expect(written.match(/host: "fcm\.googleapis\.com"/g)).toHaveLength(5)
  for (const secret of ["secret-path", "secret text", "Ann", JSON.parse(browser.token).p256dh, JSON.parse(browser.token).auth]) {
    expect(written).not.toContain(secret)
  }
})
