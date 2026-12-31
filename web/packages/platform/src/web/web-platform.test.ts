// @vitest-environment happy-dom
import { beforeEach, describe, expect, it } from "vitest"
import type { PageHideEvent, PersistentStorage } from "../platform"
import type { WebEnv } from "./env"
import { createWebPlatform } from "./index"
import { detectOperatingSystem, webPlatformInfo } from "./info"
import { createWebLifecycle } from "./lifecycle"
import { createWebLinks } from "./links"
import { createWebStorage, promptsForPersistence } from "./storage"
import { CHROME_UA, FIREFOX_UA, flush, makeTestEnv } from "./web-env.fixture"

// Compile-time check: the real DOM objects satisfy the injected shapes.
export const realDomSatisfiesWebEnv = (w: Window, d: Document, n: Navigator): Partial<WebEnv> => ({
  window: w,
  document: d,
  navigator: n,
})

beforeEach(() => {
  document.head.replaceChildren()
  document.body.replaceChildren()
  document.title = "Inline"
})

describe("info", () => {
  const cases: [string, Parameters<typeof detectOperatingSystem>[0], string][] = [
    ["client hints macOS", { userAgent: "x", onLine: true, userAgentData: { platform: "macOS" } }, "mac"],
    ["client hints Windows", { userAgent: "x", onLine: true, userAgentData: { platform: "Windows" } }, "windows"],
    ["Chrome on Mac", { userAgent: CHROME_UA, onLine: true }, "mac"],
    ["iPad desktop UA", { userAgent: CHROME_UA, onLine: true, maxTouchPoints: 5 }, "ios"],
    ["Firefox on Linux", { userAgent: FIREFOX_UA, onLine: true }, "linux"],
    ["Windows", { userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64)", onLine: true }, "windows"],
    ["ChromeOS", { userAgent: "Mozilla/5.0 (X11; CrOS x86_64 14541.0.0)", onLine: true }, "chromeos"],
    ["Android", { userAgent: "Mozilla/5.0 (Linux; Android 14; Pixel 8)", onLine: true }, "android"],
    ["iPhone", { userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)", onLine: true }, "ios"],
    ["unknown", { userAgent: "curl/8", onLine: true }, "unknown"],
  ]
  it.each(cases)("%s", (_name, navigator, os) => {
    expect(detectOperatingSystem(navigator)).toBe(os)
  })

  it("has Cmd on Apple systems and Ctrl elsewhere", () => {
    expect(webPlatformInfo({ userAgent: CHROME_UA, onLine: true })).toEqual({ os: "mac", shortcutModifier: "meta" })
    expect(webPlatformInfo({ userAgent: FIREFOX_UA, onLine: true }).shortcutModifier).toBe("ctrl")
  })
})

describe("links", () => {
  it("opens only URLs that pass the injected check, with noopener and noreferrer", () => {
    const t = makeTestEnv()
    const links = createWebLinks(t.env, (url) => url.startsWith("https:"))
    expect(links.openExternal("javascript:alert(1)")).toBe(false)
    expect(links.openExternal("https://example.com/a")).toBe(true)
    expect(t.opened).toEqual([{ url: "https://example.com/a", target: "_blank", features: "noopener,noreferrer" }])
  })
})

describe("storage", () => {
  const manager = (persisted: boolean) => {
    const calls = { persist: 0 }
    return {
      calls,
      storage: {
        persisted: async () => persisted,
        persist: async () => {
          calls.persist++
          persisted = true
          return true
        },
        estimate: async () => ({ usage: 10, quota: 100 }),
      },
    }
  }

  const create = (userAgent: string, storage: ReturnType<typeof manager>["storage"]) => {
    const capability = createWebStorage(makeTestEnv({ userAgent, storage }).env)
    if (!capability.available) throw new Error("expected storage")
    return capability as PersistentStorage
  }

  it("is unavailable without a storage manager", () => {
    expect(createWebStorage(makeTestEnv({ storage: null }).env).available).toBe(false)
  })

  it("reports persisted state and the estimate as signals", async () => {
    const s = create(CHROME_UA, manager(false).storage)
    expect(s.persisted.get()).toBeNull()
    await flush()
    expect(s.persisted.get()).toBe(false)
    expect(s.estimate.get()).toEqual({ usage: 10, quota: 100 })
  })

  it("asks for persistence where it does not prompt", async () => {
    const m = manager(false)
    const s = create(CHROME_UA, m.storage)
    expect(s.canRequestSilently).toBe(true)
    expect(await s.requestPersistence()).toBe(true)
    expect(m.calls.persist).toBe(1)
    expect(s.persisted.get()).toBe(true)
  })

  it("does not ask in Firefox, which prompts", async () => {
    const m = manager(false)
    const s = create(FIREFOX_UA, m.storage)
    expect(s.canRequestSilently).toBe(false)
    expect(await s.requestPersistence()).toBe(false)
    expect(m.calls.persist).toBe(0)
    expect(promptsForPersistence(FIREFOX_UA)).toBe(true)
    expect(promptsForPersistence(CHROME_UA)).toBe(false)
  })

  it("can ask in Firefox when the person wants it, until it was refused", async () => {
    const m = manager(false)
    const s = create(FIREFOX_UA, m.storage)
    await flush()
    expect(s.canPrompt.get()).toBe(true)
    m.storage.persist = async () => false
    expect(await s.requestPersistence({ prompt: true })).toBe(false)
    expect(s.canPrompt.get()).toBe(false)
    const again = create(FIREFOX_UA, manager(false).storage)
    expect(await again.requestPersistence({ prompt: true })).toBe(true)
    expect([again.persisted.get(), again.canPrompt.get()]).toEqual([true, false])
    // Nothing to ask a person where the browser decides by itself.
    const chrome = create(CHROME_UA, manager(false).storage)
    await flush()
    expect(chrome.canPrompt.get()).toBe(false)
  })

  it("does not ask again when already persisted", async () => {
    const m = manager(true)
    expect(await create(CHROME_UA, m.storage).requestPersistence()).toBe(true)
    expect(m.calls.persist).toBe(0)
  })
})

describe("lifecycle", () => {
  const setup = () => {
    const t = makeTestEnv()
    const { lifecycle, dispose } = createWebLifecycle(t.env)
    const hides: PageHideEvent[] = []
    lifecycle.onPageHide((e) => hides.push(e))
    return { t, lifecycle, dispose, hides }
  }

  it("follows visibility, focus and online state", () => {
    const { t, lifecycle } = setup()
    expect([lifecycle.visible.get(), lifecycle.focused.get(), lifecycle.online.get()]).toEqual([true, true, true])
    t.setHasFocus(false)
    t.setVisibility("hidden")
    expect([lifecycle.visible.get(), lifecycle.focused.get()]).toEqual([false, false])
    t.setHasFocus(true)
    t.setVisibility("visible")
    expect([lifecycle.visible.get(), lifecycle.focused.get()]).toEqual([true, true])
    window.dispatchEvent(new Event("blur"))
    expect(lifecycle.focused.get()).toBe(false)
    window.dispatchEvent(new Event("focus"))
    expect(lifecycle.focused.get()).toBe(true)
    window.dispatchEvent(new Event("offline"))
    expect(lifecycle.online.get()).toBe(false)
    window.dispatchEvent(new Event("online"))
    expect(lifecycle.online.get()).toBe(true)
  })

  it("reports the page hiding, and whether it may come back", () => {
    const { hides } = setup()
    window.dispatchEvent(Object.assign(new Event("pagehide"), { persisted: true }))
    window.dispatchEvent(new Event("pagehide"))
    expect(hides).toEqual([{ persisted: true }, { persisted: false }])
  })

  it("dispose removes listeners", () => {
    const { lifecycle, dispose } = setup()
    dispose()
    window.dispatchEvent(new Event("offline"))
    expect(lifecycle.online.get()).toBe(true)
  })
})

describe("createWebPlatform", () => {
  it("wires every capability", () => {
    const t = makeTestEnv()
    const platform = createWebPlatform({ env: t.env, isSafeExternalUrl: () => true })
    expect(platform.notifications.available).toBe(true)
    expect(platform.storage.available).toBe(true)
    platform.dispose()
  })

  it("composes the window title with the badge and restores it on dispose", () => {
    const t = makeTestEnv()
    const platform = createWebPlatform({ env: t.env, isSafeExternalUrl: () => true })
    platform.window.setTitle("Inbox · Inline")
    platform.badge.set(5)
    t.clock.advance(500)
    expect(document.title).toBe("(5) Inbox · Inline")
    platform.dispose()
    expect(document.title).toBe("Inbox · Inline")
    expect(t.clock.pendingTimers()).toBe(0)
  })

  it("exposes the update feed for the service worker glue", () => {
    const t = makeTestEnv()
    const platform = createWebPlatform({ env: t.env, isSafeExternalUrl: () => true })
    let reloads = 0
    platform.updates.setApplyHandler(() => reloads++)
    platform.updates.report({ status: "ready", version: "1.2.3" })
    expect(platform.updater.state.get()).toEqual({ status: "ready", version: "1.2.3" })
    platform.updater.apply()
    expect(reloads).toBe(1)
    platform.dispose()
  })
})
