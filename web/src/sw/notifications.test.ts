/**
 * Notifications through the service worker: the page's notifier and the
 * worker's click handling together, in the fake browser.
 */

import { manualClock } from "@inline/platform/testing"
import type { NotificationClick, WorkerNotificationOptions } from "@inline/platform"
import { describe, expect, it } from "vitest"
import { createWorkerNotifier } from "./notifications"
import { META_CACHE } from "./protocol"
import { FakeBrowser, type FakeWindow } from "./testing/fake-browser"
import { TEST_ORIGIN } from "./testing/fake-network"
import { host, testBuild } from "./testing/test-build"

const installed = async (path = "/") => {
  const browser = new FakeBrowser()
  const build = testBuild(1)
  host(browser.network, build)
  browser.deployScript(build.config)
  const tab = await browser.openWindow(path)
  await browser.register()
  await browser.settle()
  return { browser, build, tab }
}

/** What a page in `window` gives its notifier. */
const page = (window: FakeWindow, buildId: string) => ({
  buildId,
  container: window.env(manualClock()).container!,
  locks: window.lockManager,
  caches: window.browser.caches,
  origin: TEST_ORIGIN,
  visible: () => window.visible,
})

/** A window's notifier, and the clicks it was asked to take. `takes`: whether somebody in it does. */
const notifierIn = async (window: FakeWindow, buildId: string, takes = true) => {
  const clicks: NotificationClick[] = []
  const notifier = createWorkerNotifier(page(window, buildId))
  notifier.onClick((click) => {
    if (takes) clicks.push(click)
    return takes
  })
  await window.browser.settle()
  return { notifier, clicks }
}

const options = (extra: Partial<WorkerNotificationOptions> = {}): WorkerNotificationOptions => ({
  tag: "chat_5",
  body: "Deploy?",
  url: "/c/5/m/51",
  actions: [
    { id: "yes", label: "Approve" },
    { id: "reply", label: "Reply", reply: "Message" },
  ],
  click: { tag: "chat_5_message_51", title: "Bot", data: { chatId: "5" } },
  ...extra,
})

const failed = () => {
  throw new Error("refused")
}

describe("notifications through the worker", () => {
  it("shows with buttons and a field for the reply", async () => {
    const { browser, build, tab } = await installed()
    const { notifier } = await notifierIn(tab, build.buildId)
    expect(notifier.ready()).toBe(true)
    notifier.show("Bot", options({ icon: "/a.png", silent: true }), failed)
    await browser.settle()
    const shown = browser.notifications.get("chat_5")!
    expect(shown.title).toBe("Bot")
    expect(shown.options).toMatchObject({
      tag: "chat_5",
      body: "Deploy?",
      icon: "/a.png",
      silent: true,
      actions: [
        { action: "yes", title: "Approve" },
        { action: "reply", title: "Reply", type: "text", placeholder: "Message" },
      ],
    })
  })

  it("is not ready without a worker, or with one of an older build that may not handle clicks", async () => {
    const browser = new FakeBrowser()
    const build = testBuild(1)
    host(browser.network, build)
    const alone = await browser.openWindow("/")
    expect((await notifierIn(alone, build.buildId)).notifier.ready()).toBe(false)

    const { tab } = await installed()
    expect((await notifierIn(tab, testBuild(2).buildId)).notifier.ready()).toBe(false)
  })

  it("a click goes to one window, the one at the chat, which is focused", async () => {
    const { browser, build, tab } = await installed("/c/7")
    const other = await browser.openWindow("/c/5")
    const first = await notifierIn(tab, build.buildId)
    const second = await notifierIn(other, build.buildId)
    let closed = 0
    first.notifier.show("Bot", options(), failed).onclose = () => void closed++
    await browser.settle()
    await browser.clickNotification("chat_5")
    expect(first.clicks).toEqual([])
    expect(second.clicks).toEqual([{ tag: "chat_5_message_51", data: { chatId: "5" } }])
    expect(browser.focused).toEqual([other.id])
    expect(browser.notifications.size).toBe(0)
    // The page that showed it hears that it is gone.
    expect(closed).toBe(1)
  })

  it("asks the next window when one does not take the click, and opens one when none does", async () => {
    const { browser, build, tab } = await installed("/c/5")
    const other = await browser.openWindow("/c/7")
    const first = await notifierIn(tab, build.buildId, false)
    const second = await notifierIn(other, build.buildId)
    first.notifier.show("Bot", options(), failed)
    await browser.settle()
    await browser.clickNotification("chat_5")
    expect(second.clicks).toHaveLength(1)

    await browser.closeWindow(other)
    first.notifier.show("Bot", options(), failed)
    await browser.settle()
    await browser.clickNotification("chat_5")
    expect(browser.focused).toEqual([other.id])
    expect(browser.opened).toEqual(["/c/5/m/51"])
  })

  it("a button and a typed reply act without focusing the window; Reply without a field focuses it", async () => {
    const { browser, build, tab } = await installed()
    const { notifier, clicks } = await notifierIn(tab, build.buildId)
    const press = async (action: string, reply?: string) => {
      notifier.show("Bot · 2 new", options(), failed)
      await browser.settle()
      await browser.clickNotification("chat_5", action, reply)
      return clicks.at(-1)?.press
    }
    expect(await press("yes")).toEqual({ id: "yes", label: "Approve", title: "Bot" })
    expect(await press("reply", "on it")).toEqual({ id: "reply", label: "Reply", title: "Bot", reply: "on it" })
    expect(browser.focused).toEqual([])
    expect(await press("reply")).toEqual({ id: "reply", label: "Reply", title: "Bot" })
    expect(browser.focused).toEqual([tab.id])
    expect(clicks).toHaveLength(3)
  })

  it("a window that answers too late does nothing with the click", async () => {
    const { browser, build, tab } = await installed()
    const clicks: NotificationClick[] = []
    const late = createWorkerNotifier({ ...page(tab, build.buildId), now: () => Date.now() + 60_000 })
    late.onClick((click) => clicks.push(click) > 0)
    await browser.settle()
    late.show("Bot", options(), failed)
    await browser.settle()
    await browser.clickNotification("chat_5")
    expect(clicks).toEqual([])
    expect(browser.opened).toEqual(["/c/5/m/51"])
  })

  it("keeps a typed reply on screen when no window is left to send it", async () => {
    const { browser, build, tab } = await installed()
    const { notifier } = await notifierIn(tab, build.buildId)
    notifier.show("Bot", options(), failed)
    await browser.settle()
    await browser.closeWindow(tab)
    await browser.clickNotification("chat_5", "reply", "on it")
    expect(browser.opened).toEqual([])
    const notice = browser.notifications.get("chat_5_message_51.notice")!
    expect(notice.options.body).toBe("Couldn’t send “on it”. Open the chat to try again.")
    // The next page leaves it; a click opens the chat. It is the only copy, so it stays until a window has it.
    await notifierIn(await browser.openWindow("/"), build.buildId, false)
    expect(browser.notifications.size).toBe(1)
    await browser.clickNotification("chat_5_message_51.notice")
    expect(browser.opened).toEqual(["/c/5/m/51"])
    expect([...browser.notifications].map(([key, { options: { body } }]) => [key, body])).toEqual([["chat_5_message_51.notice", notice.options.body]])
    const { clicks } = await notifierIn(await browser.openWindow("/c/5"), build.buildId)
    await browser.clickNotification("chat_5_message_51.notice")
    expect(clicks).toEqual([{ tag: "chat_5_message_51.notice", data: { chatId: "5", unsent: "on it" } }])
    expect(browser.notifications.size).toBe(0)
  })

  it("closes one that is still on its way to the screen", async () => {
    const { browser, build, tab } = await installed()
    const { notifier } = await notifierIn(tab, build.buildId)
    notifier.show("Bot", options(), failed).close()
    await browser.settle()
    expect(browser.notifications.size).toBe(0)
  })

  it("does not close the one that took its place", async () => {
    const { browser, build, tab } = await installed()
    const { notifier } = await notifierIn(tab, build.buildId)
    const first = notifier.show("one", options(), failed)
    notifier.show("two", options(), failed)
    first.close()
    await browser.settle()
    expect([...browser.notifications.values()].map((n) => n.title)).toEqual(["two"])
  })

  it("the next page closes what a page that ended without a word left, and nothing of a page that lives", async () => {
    const { browser, build, tab } = await installed()
    const other = await browser.openWindow("/")
    ;(await notifierIn(tab, build.buildId)).notifier.show("left", options({ tag: "left" }), failed)
    ;(await notifierIn(other, build.buildId)).notifier.show("kept", options({ tag: "kept" }), failed)
    await browser.settle()
    await browser.closeWindow(tab)
    await notifierIn(await browser.openWindow("/"), build.buildId)
    expect([...browser.notifications.keys()]).toEqual(["kept"])
  })

  it("says when the browser refuses", async () => {
    const { browser, build, tab } = await installed()
    const { notifier } = await notifierIn(tab, build.buildId)
    browser.refuseNotifications = true
    let refused = 0
    notifier.show("Bot", options(), () => void refused++)
    await browser.settle()
    expect(refused).toBe(1)
  })
})

describe("pushes, with no page connected", () => {
  const text = (extra: object = {}) => ({ v: 1, userId: "1", kind: "message", chatId: "5", messageId: "51", title: "Ann", body: "hello", silent: false, urgent: false, ...extra })
  const ready = async (path?: string) => {
    const { browser, build, tab } = await installed(path)
    const page = await notifierIn(tab, build.buildId)
    await page.notifier.setPushUser({ userId: "1", sounds: true })
    await browser.push.subscribe({ userVisibleOnly: true, applicationServerKey: new Uint8Array(65) })
    return { browser, build, tab, ...page }
  }

  it("shows one notification for a chat, without buttons, that opens the chat at the message", async () => {
    const { browser, tab } = await ready()
    await browser.closeWindow(tab)
    await browser.deliverPush(text())
    expect([...browser.notifications]).toHaveLength(1)
    const { title, options } = browser.notifications.get("chat_5")!
    expect([title, options.body, options.renotify, options.silent, options.requireInteraction, options.actions]).toEqual(["Ann", "hello", true, undefined, undefined, undefined])
    await browser.clickNotification("chat_5")
    expect(browser.opened).toEqual(["/c/5/m/51"])
    expect(browser.notifications.size).toBe(0)
  })

  it("a second message within seconds takes the first one's place without a sound; an urgent one is announced and stays", async () => {
    const { browser } = await ready()
    await browser.deliverPush(text())
    await browser.deliverPush(text({ messageId: "52", body: "again" }))
    let { options } = browser.notifications.get("chat_5")!
    expect([options.body, options.renotify, options.silent]).toEqual(["again", undefined, true])
    await browser.deliverPush(text({ messageId: "53", urgent: true }))
    options = browser.notifications.get("chat_5")!.options
    expect([options.renotify, options.silent, options.requireInteraction]).toEqual([true, undefined, true])
    await browser.deliverPush(text({ chatId: "6", messageId: "61" }))
    expect(browser.notifications.get("chat_6")!.options.silent).toBeUndefined()
  })

  it("makes no sound for a silent message, or with sounds off", async () => {
    const { browser, notifier } = await ready()
    await browser.deliverPush(text({ silent: true }))
    await notifier.setPushUser({ userId: "1", sounds: false })
    await browser.deliverPush(text({ chatId: "6" }))
    expect([...browser.notifications.values()].map(({ options }) => [options.silent, options.renotify])).toEqual([[true, true], [true, true]])
  })

  it("signed out, shows nothing, keeps nothing and ends the subscription", async () => {
    const { browser, notifier } = await ready()
    await browser.deliverPush(text())
    await notifier.setPushUser(undefined)
    await notifier.clearLeftBehind()
    expect(await notifier.hasPushUser()).toBe(false)
    await browser.deliverPush(text({ messageId: "52" }))
    expect(browser.notifications.size).toBe(0)
    expect(browser.push.subscription).toBeNull()
    expect(await (await browser.caches.open(META_CACHE)).keys()).toEqual([])
  })

  it("shows nothing of another account", async () => {
    const { browser } = await ready()
    await browser.deliverPush(text({ userId: "2" }))
    expect(browser.notifications.size).toBe(0)
    expect(browser.push.subscription).not.toBeNull()
  })

  it.each([undefined, "not json", null, {}])("one that cannot be read (%j) still shows that something came", async (content) => {
    const { browser } = await ready()
    await browser.deliverPush(content)
    expect([...browser.notifications.values()].map(({ title, options }) => [title, options.body])).toEqual([["Inline", "You have a new message"]])
    await browser.clickNotification("inline")
    expect(browser.focused).toHaveLength(1)
  })

  it("a click finds a window that is open, also when no message is named", async () => {
    const { browser, tab, clicks } = await ready()
    await browser.deliverPush(text({ messageId: undefined }))
    await browser.clickNotification("chat_5")
    expect(clicks).toEqual([{ tag: "chat_5", data: { kind: "message", userId: "1", chatId: "5" } }])
    expect([browser.focused, browser.opened]).toEqual([[tab.id], []])
  })

  it("a page that is back does not tell of the same message again; hidden, it takes the notification over without a word", async () => {
    const { browser, tab, notifier } = await ready()
    await browser.deliverPush(text())
    const same = options({ click: { tag: "chat_5_message_51", title: "Ann", data: { chatId: "5", messageId: "51" } } })
    await notifier.clearLeftBehind()
    expect(browser.notifications.size).toBe(0)
    notifier.show("Ann", same, failed)
    await browser.settle()
    expect(browser.notifications.size).toBe(0)

    tab.visible = false
    const shown = notifier.show("Ann", same, failed)
    await browser.settle()
    expect(browser.notifications.get("chat_5")!.options.silent).toBe(true)
    shown.close()
    expect(browser.notifications.size).toBe(0)

    notifier.show("Ann", options({ click: { tag: "chat_5_message_52", title: "Ann", data: { chatId: "5", messageId: "52" } } }), failed)
    await browser.settle()
    expect(browser.notifications.get("chat_5")!.options.silent).toBeUndefined()
  })

  it("the next page closes what pushes left", async () => {
    const { browser, build, tab } = await ready()
    await browser.closeWindow(tab)
    await browser.deliverPush(text())
    await notifierIn(await browser.openWindow("/"), build.buildId)
    expect(browser.notifications.size).toBe(0)
  })
})
