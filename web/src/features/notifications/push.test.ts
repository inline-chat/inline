/**
 * The page's half of Web Push with the real worker half, in the fake browser:
 * what a person's switch does to the subscription, the server and the screen.
 */

import { userId, type UserID } from "@inline/ids"
import { computed, signal } from "@inline/reactive"
import { createFakePlatform, manualClock } from "@inline/platform/testing"
import { describe, expect, it } from "vitest"
import { createWorkerNotifier } from "../../sw/notifications"
import { FakeBrowser, type FakeWindow } from "../../sw/testing/fake-browser"
import { TEST_ORIGIN } from "../../sw/testing/fake-network"
import { host, testBuild } from "../../sw/testing/test-build"
import { PushSync } from "./push"
import { NotificationSwitch, NOTIFICATIONS_STORAGE_KEY } from "./switch"

const ME = userId("1")
const key = (fill: number) => new Uint8Array(65).fill(fill)

/** A lock as the browser has it: one holder at a time, across tabs. */
const fakeLocks = () => {
  let last: Promise<unknown> = Promise.resolve()
  return {
    request: (_name: string, held: () => Promise<unknown>) => {
      const run = last.then(held)
      last = run.catch(() => undefined)
      return run
    },
  }
}

const fakeStorage = () => {
  const values = new Map<string, string>()
  return {
    getItem: (name: string) => values.get(name) ?? null,
    setItem: (name: string, value: string) => void values.set(name, value),
    removeItem: (name: string) => void values.delete(name),
  }
}

const setup = async (options: { pageBuild?: number } = {}) => {
  const browser = new FakeBrowser()
  const build = testBuild(1)
  host(browser.network, build)
  browser.deployScript(build.config)
  const storage = fakeStorage()
  const locks = fakeLocks()
  /** What reached the push service and the server, in order. */
  const { calls } = browser.push
  const server = { key: key(4) as Uint8Array<ArrayBuffer> | undefined, accepts: true }

  const tab = async (pageOptions: { user?: UserID; leads?: boolean; connected?: boolean } = {}) => {
    const window: FakeWindow = await browser.openWindow("/")
    if (!browser.registration) await browser.register()
    const worker = createWorkerNotifier({
      buildId: testBuild(options.pageBuild ?? 1).buildId,
      container: window.env(manualClock()).container!,
      locks: window.lockManager,
      caches: browser.caches,
      origin: TEST_ORIGIN,
      visible: () => window.visible,
    })
    const account = signal<UserID | undefined>("user" in pageOptions ? pageOptions.user : ME)
    const { platform, notifications } = createFakePlatform({ notificationPermission: "granted" })
    const choice = new NotificationSwitch({ notifications: platform.notifications, account, storage })
    const leads = signal(pageOptions.leads ?? true)
    const connected = signal(pageOptions.connected ?? true)
    const visible = signal(true)
    const sounds = signal(true)
    const active: boolean[] = []
    const errors: unknown[] = []
    const sync = new PushSync({
      worker,
      locks,
      leads,
      user: computed(() => (choice.on.get() ? account.get() : undefined)),
      reread: () => choice.reread(),
      sounds,
      connected,
      visible,
      serverKey: async () => {
        calls.push("key")
        return server.key
      },
      register: async ({ endpoint, p256dh, auth }) => {
        calls.push(`register ${endpoint.split("/").at(-1)} ${p256dh.length} ${auth.length}`)
        return server.accepts
      },
      unregister: async () => void calls.push("unregister"),
      onActive: (on) => void active.push(on),
      onError: (error) => void errors.push(error),
    })
    const settle = async () => {
      await browser.settle()
      await sync.settled
      await browser.settle()
    }
    await settle()
    return { window, worker, account, choice, leads, connected, visible, sounds, active, errors, sync, notifications, settle }
  }
  const push = (messageId: string, chatId = "5") =>
    browser.deliverPush({ v: 1, userId: ME, kind: "message", chatId, messageId, title: "Ann", body: "hello" })
  return { browser, build, calls, server, storage, tab, push }
}

describe("web push for this browser", () => {
  it("while the switch is off, asks nothing of the server or the push service", async () => {
    const { calls, tab } = await setup()
    const { connected, visible, settle, active } = await tab()
    connected.set(false)
    connected.set(true)
    visible.set(false)
    visible.set(true)
    await settle()
    expect(calls).toEqual([])
    expect(active).not.toContain(true)
  })

  it("on: writes down whom it is for, subscribes with the server's key and tells the server, once", async () => {
    const { browser, calls, tab, push } = await setup()
    const page = await tab()
    const { subscribe } = browser.push
    let writtenDown: boolean | undefined
    browser.push.subscribe = async (options) => {
      writtenDown = await page.worker.hasPushUser()
      return subscribe(options)
    }
    await page.choice.turnOn()
    await page.settle()
    expect(writtenDown).toBe(true)
    expect(calls).toEqual(["key", "subscribe 1", "register 1 65 16"])
    expect(page.active.at(-1)).toBe(true)

    page.connected.set(false)
    page.connected.set(true)
    await page.settle()
    expect(calls).toHaveLength(3)

    // Sounds are the worker's business only.
    page.sounds.set(false)
    await page.settle()
    await push("51")
    expect(browser.notifications.get("chat_5")!.options.silent).toBe(true)
    expect(calls).toHaveLength(3)
    expect(page.errors).toEqual([])
  })

  it("off: ends the subscription first, closes what pushes showed and tells the server", async () => {
    const { browser, calls, tab, push } = await setup()
    const page = await tab()
    await page.choice.turnOn()
    await page.settle()
    await push("51")
    page.visible.set(false)
    calls.length = 0
    page.choice.turnOff()
    await page.settle()
    expect(calls).toEqual(["unsubscribe", "unregister"])
    expect([browser.push.subscription, browser.notifications.size, await page.worker.hasPushUser(), page.active.at(-1)]).toEqual([null, 0, false, false])
  })

  it("off: where the browser cannot end the subscription, pushes still show nothing and the server is told", async () => {
    const { browser, calls, tab, push } = await setup()
    const page = await tab()
    await page.choice.turnOn()
    await page.settle()
    const { subscription } = browser.push
    browser.push.subscription = { ...subscription!, unsubscribe: () => Promise.reject(new Error("synthetic")) }
    calls.length = 0
    page.choice.turnOff()
    await page.settle()
    await push("51")
    expect(browser.notifications.size).toBe(0)
    expect(calls).toEqual(["unregister"])
  })

  it("the last of quick changes stays, with two tabs", async () => {
    const { browser, tab } = await setup()
    const page = await tab()
    const other = await tab({ leads: false })
    await page.choice.turnOn()
    page.choice.turnOff()
    // The other one takes over and has not heard of any of it.
    other.leads.set(true)
    await page.settle()
    await other.settle()
    expect(browser.push.subscription).toBeNull()

    await page.choice.turnOn()
    page.choice.turnOff()
    await page.choice.turnOn()
    await page.settle()
    expect(browser.push.subscription).not.toBeNull()
  })

  it("a tab that has not heard of another tab's change goes by the change", async () => {
    const { browser, tab } = await setup()
    const page = await tab()
    const early = await tab({ leads: false })
    await page.choice.turnOn()
    await page.settle()
    early.leads.set(true)
    await early.settle()
    expect(browser.push.subscription).not.toBeNull()

    page.choice.turnOff()
    await page.settle()
    early.connected.set(false)
    early.connected.set(true)
    await early.settle()
    expect(browser.push.subscription).toBeNull()
  })

  it("a tab that does not lead does nothing", async () => {
    const { calls, tab } = await setup()
    const page = await tab({ leads: false })
    await page.choice.turnOn()
    await page.settle()
    expect(calls).toEqual([])
  })

  it("subscribes again when the server's key is another one, and keeps the subscription when it is not", async () => {
    const { browser, calls, server, storage, tab } = await setup()
    storage.setItem(NOTIFICATIONS_STORAGE_KEY, ME)
    const first = await tab()
    await first.settle()
    first.sync.dispose()
    await browser.closeWindow(first.window)
    calls.length = 0

    const second = await tab()
    expect(calls).toEqual(["key", "register 1 65 16"])
    second.sync.dispose()
    await browser.closeWindow(second.window)
    calls.length = 0

    server.key = key(5)
    await tab()
    expect(calls).toEqual(["key", "unsubscribe", "subscribe 2", "register 2 65 16"])
  })

  it("waits for the connection, and for a worker that can show a push", async () => {
    const { calls, tab } = await setup()
    const page = await tab({ connected: false })
    await page.choice.turnOn()
    await page.settle()
    expect(calls).toEqual([])
    page.connected.set(true)
    await page.settle()
    expect(calls).toHaveLength(3)

    const older = await setup({ pageBuild: 2 })
    const early = await older.tab()
    await early.choice.turnOn()
    await early.settle()
    expect(older.calls).toEqual([])
    const next = testBuild(2)
    host(older.browser.network, next)
    older.browser.deployScript(next.config)
    await older.browser.softUpdate()
    older.browser.workers.at(-1)!.skipWaitingCalled = true
    await older.browser.tryActivate()
    await early.settle()
    expect(older.calls).toHaveLength(3)
  })

  it("a server that sends no pushes leaves the browser alone; one that refuses is asked again with the next connection", async () => {
    const { browser, calls, server, tab } = await setup()
    server.key = undefined
    const page = await tab()
    await page.choice.turnOn()
    await page.settle()
    expect(calls).toEqual(["key"])
    server.key = key(4)
    server.accepts = false
    page.connected.set(false)
    page.connected.set(true)
    await page.settle()
    expect(calls.slice(1)).toEqual(["key", "subscribe 1", "register 1 65 16"])
    expect(page.active).not.toContain(true)
    server.accepts = true
    page.connected.set(false)
    page.connected.set(true)
    await page.settle()
    expect(calls.slice(4)).toEqual(["register 1 65 16"])
    expect(page.active.at(-1)).toBe(true)
    expect(browser.push.subscription).not.toBeNull()
  })

  it("signed out, also before this page started, ends it; the next account starts with it off", async () => {
    const { browser, calls, tab } = await setup()
    const page = await tab()
    await page.choice.turnOn()
    await page.settle()
    page.sync.dispose()
    await browser.closeWindow(page.window)
    calls.length = 0

    const next = await tab({ user: undefined })
    expect(calls).toEqual(["unsubscribe", "unregister"])
    expect(await next.worker.hasPushUser()).toBe(false)
    next.account.set(userId("2"))
    await next.settle()
    expect(calls).toHaveLength(2)
    expect(browser.push.subscription).toBeNull()
  })

  it("a permission taken away in the browser ends it", async () => {
    const { browser, tab } = await setup()
    const page = await tab()
    await page.choice.turnOn()
    await page.settle()
    page.notifications.setPermission("denied")
    await page.settle()
    expect(browser.push.subscription).toBeNull()
  })

  it("closes what a push showed once the page is looked at, and once its connection is back while it is", async () => {
    const { browser, tab, push } = await setup()
    const page = await tab()
    await page.choice.turnOn()
    await page.settle()
    page.visible.set(false)
    page.connected.set(false)
    await push("51")
    page.connected.set(true)
    await page.settle()
    // Nobody has seen it yet.
    expect(browser.notifications.size).toBe(1)
    page.visible.set(true)
    await page.settle()
    expect(browser.notifications.size).toBe(0)

    page.connected.set(false)
    await push("52")
    expect(browser.notifications.size).toBe(1)
    page.connected.set(true)
    await page.settle()
    expect(browser.notifications.size).toBe(0)
  })
})
