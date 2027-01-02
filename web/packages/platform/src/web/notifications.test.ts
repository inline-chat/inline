// @vitest-environment happy-dom
import { describe, expect, it } from "vitest"
import type { NotificationClick, Notifications } from "../platform"
import type { WorkerNotificationOptions, WorkerNotifier } from "./env"
import { BURST_MS, createWebNotifications, SHOWN_TAG_MEMORY } from "./notifications"
import { flush, makeTestEnv } from "./web-env.fixture"

const setup = (permission = "granted") => {
  const t = makeTestEnv({ notificationPermission: permission })
  const created = createWebNotifications(t.env)
  if (!created.capability.available) throw new Error("expected notifications")
  return { t, n: created.capability as Notifications, dispose: created.dispose }
}

/** Service worker notifications, on screen until closed. */
const fakeWorker = (startsReady: boolean) => {
  let ready = startsReady
  const shown: { title: string; options: WorkerNotificationOptions; failed: () => void; closed: boolean }[] = []
  let listener: ((click: NotificationClick) => boolean) | undefined
  const notifier: WorkerNotifier = {
    ready: () => ready,
    show(title, options, failed) {
      const entry = { title, options, failed, closed: false }
      shown.push(entry)
      return { onclick: null, onclose: null, close: () => void (entry.closed = true) }
    },
    onClick: (each) => void (listener = each),
  }
  return { notifier, shown, setReady: (next: boolean) => void (ready = next), click: (click: NotificationClick) => listener?.(click) }
}

const message = (tag: string, chatId = "1") => ({
  tag,
  title: "Mo",
  body: "hello",
  data: { chatId, messageId: tag },
})

describe("web notifications", () => {
  it("is unavailable without the Notification API", () => {
    const t = makeTestEnv({ notifications: false })
    expect(createWebNotifications(t.env).capability).toEqual({ available: false, reason: "no-notification-api" })
  })

  it("is unavailable in Chrome on Android, which refuses a page's notifications; Firefox shows them", () => {
    const firefox = makeTestEnv({ userAgent: "Mozilla/5.0 (Android 15; Mobile; rv:145.0) Gecko/145.0 Firefox/145.0" })
    expect(createWebNotifications(firefox.env).capability.available).toBe(true)
    const t = makeTestEnv({ userAgent: "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Mobile Safari/537.36" })
    expect(createWebNotifications(t.env).capability).toEqual({ available: false, reason: "page-notifications-refused" })
  })

  it("prompts and publishes the answer", async () => {
    const { t, n } = setup("default")
    expect(n.permission.get()).toBe("default")
    t.notifications.state.answer = "denied"
    expect(await n.requestPermission()).toBe("denied")
    expect(n.permission.get()).toBe("denied")
    expect(t.notifications.state.requests).toBe(1)
  })

  it("does not prompt again once decided", async () => {
    const { t, n } = setup("denied")
    expect(await n.requestPermission()).toBe("denied")
    expect(t.notifications.state.requests).toBe(0)
  })

  it("follows permission changes made in browser settings", async () => {
    const { t, n } = setup("granted")
    await flush()
    t.notifications.state.permission = "denied"
    t.permissionStatus.change("denied")
    expect(n.permission.get()).toBe("denied")
  })

  it("reads the permission again as the person comes back, for a browser that does not tell of a change in another tab", () => {
    const { t, n, dispose } = setup("default")
    t.notifications.state.permission = "granted"
    t.setVisibility("visible")
    expect(n.permission.get()).toBe("granted")
    t.notifications.state.permission = "denied"
    window.dispatchEvent(new Event("focus"))
    expect(n.permission.get()).toBe("denied")
    dispose()
    t.notifications.state.permission = "granted"
    window.dispatchEvent(new Event("focus"))
    expect(n.permission.get()).toBe("denied")
  })

  it("reads the permission again when another tab stores something, as the notifications switch does once it is allowed", () => {
    const { t, n, dispose } = setup("default")
    t.notifications.state.permission = "granted"
    window.dispatchEvent(new Event("storage"))
    expect(n.permission.get()).toBe("granted")
    dispose()
    t.notifications.state.permission = "denied"
    window.dispatchEvent(new Event("storage"))
    expect(n.permission.get()).toBe("granted")
  })

  it("shows only with permission", () => {
    const { t, n } = setup("default")
    expect(n.show(message("a"))).toBe(false)
    expect(t.notifications.instances).toHaveLength(0)
  })

  it("passes the tag and options through", () => {
    const { t, n } = setup()
    expect(n.show({ ...message("chat_1_message_9"), icon: "/a.png", silent: true, urgent: true })).toBe(true)
    expect(t.notifications.instances[0]?.title).toBe("Mo")
    expect(t.notifications.instances[0]?.options).toEqual({
      tag: "chat_1_message_9",
      body: "hello",
      icon: "/a.png",
      silent: true,
      requireInteraction: true,
    })
  })

  it("shows a tag once per context, even after it closed", () => {
    const { t, n } = setup()
    expect(n.show(message("x"))).toBe(true)
    expect(n.show(message("x"))).toBe(false)
    n.close("x")
    expect(n.show(message("x"))).toBe(false)
    expect(t.notifications.instances).toHaveLength(1)
  })

  it("forgets the oldest tags beyond its memory", () => {
    const { n } = setup()
    for (let i = 0; i <= SHOWN_TAG_MEMORY; i++) n.show(message(`t${i}`))
    expect(n.show(message("t0"))).toBe(true)
    expect(n.show(message(`t${SHOWN_TAG_MEMORY}`))).toBe(false)
  })

  it("a click focuses the window, closes it and reports its data", () => {
    const { t, n } = setup()
    const clicks: NotificationClick[] = []
    n.onClick((c) => clicks.push(c) > 0)
    n.show(message("m1", "42"))
    t.notifications.instances[0]?.onclick?.({})
    expect(t.focusCalls.count).toBe(1)
    expect(t.notifications.instances[0]?.closed).toBe(true)
    expect(clicks).toEqual([{ tag: "m1", data: { chatId: "42", messageId: "m1" } }])
  })

  it("closes by tag and by data", () => {
    const { t, n } = setup()
    n.show(message("a", "1"))
    n.show(message("b", "2"))
    n.show(message("c", "2"))
    n.close("a")
    expect(t.notifications.instances.map((i) => i.closed)).toEqual([true, false, false])
    n.closeWhere((data) => data["chatId"] === "2")
    expect(t.notifications.instances.map((i) => i.closed)).toEqual([true, true, true])
  })

  describe("a group", () => {
    const lunch = (id: number) => ({ ...message(`m${id}`), group: "chat_1", body: `line ${id}` })

    it("has one notification: a burst changes it in place, counts, and sounds once", () => {
      const { t, n } = setup()
      for (let id = 1; id <= 4; id++) {
        n.show(lunch(id))
        t.clock.advance(1_000)
      }
      const { instances } = t.notifications
      expect(instances.map((x) => [x.title, x.options?.body, x.options?.tag, x.options?.silent === true])).toEqual([
        ["Mo", "line 1", "chat_1", false],
        ["Mo · 2 new", "line 2", "chat_1", true],
        ["Mo · 3 new", "line 3", "chat_1", true],
        ["Mo · 4 new", "line 4", "chat_1", true],
      ])
      // The browser replaces it by its tag: closing it would make it flash.
      expect(instances.every((x) => !x.closed)).toBe(true)
      // Another conversation has its own.
      n.show({ ...message("other", "2"), group: "chat_2" })
      expect(instances.at(-1)?.options).toMatchObject({ tag: "chat_2" })
      expect(instances.at(-1)?.options?.silent).toBeUndefined()
    })

    it("announces a message that comes later, and starts over once it was dismissed or read", () => {
      const { t, n } = setup()
      const { instances } = t.notifications
      n.show(lunch(1))
      t.clock.advance(BURST_MS)
      n.show(lunch(2))
      expect(instances[0]?.closed).toBe(true)
      expect(instances[1]).toMatchObject({ title: "Mo · 2 new", closed: false })
      expect(instances[1]?.options?.silent).toBeUndefined()
      instances[1]!.close()
      n.show(lunch(3))
      expect(instances[2]?.title).toBe("Mo")
    })

    it("closes with its newest message, not with an earlier one", () => {
      const { t, n } = setup()
      n.show(lunch(1))
      n.show(lunch(2))
      const shown = t.notifications.instances.at(-1)!
      n.close("m1")
      expect(shown.closed).toBe(false)
      n.close("m2")
      expect(shown.closed).toBe(true)
    })

    it("shows the others again, without a sound, when its newest message is deleted", () => {
      const { t, n } = setup()
      const { instances } = t.notifications
      for (const id of [1, 2, 3]) n.show(lunch(id))
      n.withdraw("m2")
      expect(instances).toHaveLength(3)
      n.withdraw("m3")
      expect(instances.at(-1)).toMatchObject({ title: "Mo", closed: false, options: { body: "line 1", tag: "chat_1", silent: true } })
      const clicks: NotificationClick[] = []
      n.onClick((event) => clicks.push(event) > 0)
      instances.at(-1)?.onclick?.({})
      expect(clicks.map(({ tag }) => tag)).toEqual(["m1"])
      n.show(lunch(4))
      expect(instances.at(-1)?.title).toBe("Mo")
      n.withdraw("m4")
      expect(instances.at(-1)?.closed).toBe(true)
    })
  })

  it("forgets a notification the user dismissed", () => {
    const { t, n } = setup()
    n.show(message("a"))
    t.notifications.instances[0]?.close()
    n.close("a")
    expect(t.notifications.instances[0]?.closed).toBe(true)
  })

  it("returns false when the constructor throws (Android Chrome)", () => {
    const { t, n } = setup()
    t.notifications.state.throwOnCreate = true
    expect(n.show(message("a"))).toBe(false)
    t.notifications.state.throwOnCreate = false
    expect(n.show(message("a"))).toBe(true)
  })

  describe("through the service worker", () => {
    const withWorker = (options: { userAgent?: string; ready?: boolean } = {}) => {
      const t = makeTestEnv({ notificationPermission: "granted", ...(options.userAgent ? { userAgent: options.userAgent } : {}) })
      const worker = fakeWorker(options.ready ?? true)
      Object.assign(t.notifications.api, { maxActions: 2 })
      const { capability } = createWebNotifications(t.env, worker.notifier)
      if (!capability.available) throw new Error("expected notifications")
      return { t, worker, n: capability as Notifications }
    }
    const asked = {
      ...message("a"),
      url: "/c/1/m/a",
      actions: ["yes", "no", "reply"].map((id) => ({ id, label: id })),
    }

    it("shows it there, with as many buttons as the browser has, and closes it", () => {
      const { t, worker, n } = withWorker()
      expect(n.buttons()).toBe(2)
      expect(n.show(asked)).toBe(true)
      expect(t.notifications.instances).toHaveLength(0)
      expect(worker.shown).toMatchObject([
        {
          title: "Mo",
          closed: false,
          options: {
            tag: "a",
            body: "hello",
            url: "/c/1/m/a",
            actions: [{ id: "yes" }, { id: "no" }],
            click: { tag: "a", title: "Mo", data: asked.data },
          },
        },
      ])
      n.close("a")
      expect(worker.shown[0]?.closed).toBe(true)
    })

    it("reports a click, and whether it was taken", () => {
      const { worker, n } = withWorker()
      const clicks: NotificationClick[] = []
      const click: NotificationClick = { tag: "a", data: asked.data, press: { id: "yes", label: "yes", title: "Mo" } }
      expect(worker.click(click)).toBe(false)
      n.onClick((each) => clicks.push(each) > 0)
      expect(worker.click(click)).toBe(true)
      expect(clicks).toEqual([click])
    })

    it("the page shows it, without buttons, until the worker is ready or when the browser refuses", () => {
      const waiting = withWorker({ ready: false })
      expect(waiting.n.buttons()).toBe(0)
      waiting.n.show(asked)
      expect(waiting.worker.shown).toEqual([])
      expect(waiting.t.notifications.instances).toHaveLength(1)

      const refused = withWorker()
      refused.n.show(asked)
      refused.worker.shown[0]?.failed()
      expect(refused.t.notifications.instances).toHaveLength(1)
      refused.n.close("a")
      expect(refused.t.notifications.instances[0]?.closed).toBe(true)
    })

    it("leaves one per group when the worker becomes ready, or goes, between two messages", () => {
      const { t, worker, n } = withWorker({ ready: false })
      const { instances } = t.notifications
      // The browser replaces by tag only what was shown the same way.
      n.show({ ...message("a"), group: "chat_1" })
      worker.setReady(true)
      n.show({ ...message("b"), group: "chat_1" })
      expect([instances[0]?.closed, worker.shown[0]?.closed]).toEqual([true, false])
      worker.setReady(false)
      n.show({ ...message("c"), group: "chat_1" })
      expect([worker.shown[0]?.closed, instances[1]?.closed]).toEqual([true, false])
      n.close("c")
      expect(instances[1]?.closed).toBe(true)
    })

    it("works in Chrome on Android", () => {
      const { n, worker } = withWorker({ userAgent: "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Mobile Safari/537.36" })
      expect(n.show(asked)).toBe(true)
      expect(worker.shown).toHaveLength(1)
    })
  })

  it("shows nothing after dispose", () => {
    const { n, dispose } = setup()
    dispose()
    expect(n.show(message("a"))).toBe(false)
  })
})
