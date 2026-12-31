/**
 * Notifications through the service worker: the page's notifier and the
 * worker's click handling together, in the fake browser.
 */

import { manualClock } from "@inline/platform/testing"
import type { NotificationClick, WorkerNotificationOptions } from "@inline/platform"
import { describe, expect, it } from "vitest"
import { createWorkerNotifier } from "./notifications"
import { FakeBrowser, type FakeWindow } from "./testing/fake-browser"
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

/** A window's notifier, and the clicks it was asked to take. `takes`: whether somebody in it does. */
const notifierIn = async (window: FakeWindow, buildId: string, takes = true) => {
  const clicks: NotificationClick[] = []
  const notifier = createWorkerNotifier({ buildId, container: window.env(manualClock()).container!, locks: window.lockManager })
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
    const late = createWorkerNotifier({
      buildId: build.buildId,
      container: tab.env(manualClock()).container!,
      locks: tab.lockManager,
      now: () => Date.now() + 60_000,
    })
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
