import { describe, expect, it } from "vitest"
import { effect } from "@inline/reactive"
import type { NotificationClick, Notifications } from "../platform"
import { createFakePlatform } from "./index"

const notificationsOf = (fake: ReturnType<typeof createFakePlatform>) => {
  const capability = fake.platform.notifications
  if (!capability.available) throw new Error("expected notifications")
  return capability as Notifications
}

describe("fake platform", () => {
  it("records notifications, de-duplicates tags and drives clicks", () => {
    const fake = createFakePlatform()
    const n = notificationsOf(fake)
    const clicks: NotificationClick[] = []
    n.onClick((c) => clicks.push(c) > 0)
    expect(n.show({ tag: "a", title: "A", data: { chatId: "1" } })).toBe(true)
    expect(n.show({ tag: "a", title: "A again", data: { chatId: "1" } })).toBe(false)
    n.show({ tag: "b", title: "B", data: { chatId: "2" } })
    expect(fake.notifications.shown.map((r) => r.tag)).toEqual(["a", "b"])
    fake.notifications.click("a")
    expect(clicks).toEqual([{ tag: "a", data: { chatId: "1" } }])
    n.closeWhere((d) => d["chatId"] === "2")
    expect(fake.notifications.openTags()).toEqual([])
    expect(fake.notifications.closedTags).toEqual(["a", "b"])
    expect(() => fake.notifications.click("a")).toThrow()
  })

  it("answers a permission prompt as the test says", async () => {
    const fake = createFakePlatform({ notificationPermission: "default", permissionAnswer: "denied" })
    const n = notificationsOf(fake)
    expect(await n.requestPermission()).toBe("denied")
    expect(fake.notifications.permissionRequests).toBe(1)
    expect(n.show({ tag: "x", title: "x", data: {} })).toBe(false)
  })

  it("can be a context without notifications", () => {
    expect(createFakePlatform({ notificationsAvailable: false }).platform.notifications.available).toBe(false)
  })

  it("applies the real badge rule on its clock", () => {
    const fake = createFakePlatform()
    fake.platform.badge.set(2)
    fake.clock.advance(499)
    expect(fake.badge.applied).toEqual([])
    fake.clock.advance(1)
    fake.platform.badge.set(0)
    expect(fake.badge.applied).toEqual([2, 0])
    expect(fake.platform.badge.count.get()).toBe(0)
  })

  it("records links, opened and refused", () => {
    const fake = createFakePlatform()
    expect(fake.platform.links.openExternal("https://inline.chat")).toBe(true)
    expect(fake.platform.links.openExternal("javascript:void 0")).toBe(false)
    expect(fake.links).toEqual({ opened: ["https://inline.chat"], refused: ["javascript:void 0"] })
  })

  it("lets a test drive visibility, focus and online state", () => {
    const fake = createFakePlatform()
    const { lifecycle } = fake.platform
    const seen: string[] = []
    const stop = effect(() => {
      seen.push(`${lifecycle.visible.get()}/${lifecycle.focused.get()}/${lifecycle.online.get()}`)
    })
    fake.lifecycle.setVisible(false)
    fake.lifecycle.setOnline(false)
    fake.lifecycle.setVisible(true)
    fake.lifecycle.setFocused(true)
    stop()
    expect(seen).toEqual(["true/true/true", "false/false/true", "false/false/false", "true/false/false", "true/true/false"])
  })

  it("feeds the updater", () => {
    const fake = createFakePlatform()
    fake.updates.report({ status: "ready" })
    fake.platform.updater.apply()
    expect(fake.appliedUpdates).toBe(1)
  })
})
