// @vitest-environment happy-dom
/** The page whose files are missing, because a deploy is swapping two builds. */
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const source = readFileSync(join(import.meta.dirname, "boot-guard.js"), "utf8")

const ORIGIN = "https://app.test"
const KEY = "inline.boot.retries"

/** One page load after another in one tab: what the script sees, and what it does. */
class Tab {
  readonly kept = new Map<string, string>()
  online = true
  storage = true
  reloads = 0
  private page = new EventTarget()

  load() {
    document.body.replaceChildren()
    this.page = new EventTarget()
    const window = Object.assign(this.page, { location: { origin: ORIGIN, reload: () => void this.reloads++ } })
    const sessionStorage = {
      getItem: (key: string) => this.kept.get(key) ?? null,
      setItem: (key: string, value: string) => void this.kept.set(key, value),
      removeItem: (key: string) => void this.kept.delete(key),
    }
    Object.defineProperty(window, "sessionStorage", {
      get: () => {
        if (!this.storage) throw new Error("SecurityError")
        return sessionStorage
      },
    })
    const navigator = Object.defineProperty({}, "onLine", { get: () => this.online })
    new Function("window", "document", "navigator", source)(window, document, navigator)
  }

  missing(tagName: "SCRIPT" | "LINK", path: string, rel = "") {
    const event = new Event("error")
    const url = path.startsWith("/") ? ORIGIN + path : path
    Object.defineProperty(event, "target", { value: { tagName, rel, src: tagName === "SCRIPT" ? url : undefined, href: tagName === "LINK" ? url : undefined } })
    this.page.dispatchEvent(event)
  }

  emit(type: string) {
    this.page.dispatchEvent(new Event(type))
  }
}

const text = () => document.body.textContent
let tab: Tab
beforeEach(() => {
  vi.useFakeTimers()
  tab = new Tab()
})
afterEach(() => {
  vi.useRealTimers()
  document.body.replaceChildren()
})

describe("a page whose files are gone", () => {
  it("is a classic script", () => {
    expect(source).not.toMatch(/^\s*(import|export)\b/m)
  })

  it("says so and loads again, later each time, then asks the person", () => {
    const waits: number[] = []
    for (let load = 0; load < 7; load++) {
      tab.load()
      tab.missing("SCRIPT", "/assets/index-a.js")
      expect(text()).toBe("Loading Inline…")
      const before = tab.reloads
      let seconds = 0
      while (tab.reloads === before && seconds < 100) {
        vi.advanceTimersByTime(1000)
        seconds++
      }
      waits.push(seconds)
    }
    expect(waits).toEqual([2, 4, 8, 16, 30, 30, 30])

    tab.load()
    tab.missing("SCRIPT", "/assets/index-a.js")
    vi.advanceTimersByTime(600_000)
    expect(tab.reloads).toBe(7)
    expect(document.querySelector('[role="alert"]')?.textContent).toContain("Inline couldn't load.")
    document.querySelector("button")!.click()
    expect(tab.reloads).toBe(8)
    // The person's reload starts over.
    tab.load()
    tab.missing("SCRIPT", "/assets/index-a.js")
    expect(text()).toBe("Loading Inline…")
  })

  it("keeps the line while it loads again, and takes it away with the count when the app shows", () => {
    tab.load()
    expect(text()).toBe("")
    tab.missing("SCRIPT", "/assets/index-a.js")
    vi.advanceTimersByTime(2000)
    tab.load()
    expect(text()).toBe("Loading Inline…")
    tab.emit("inline-shown")
    expect(text()).toBe("")
    expect(tab.kept.has(KEY)).toBe(false)
    // What fails to load from here on is the app's to handle.
    tab.missing("LINK", "/assets/settings-a.css", "stylesheet")
    vi.advanceTimersByTime(600_000)
    expect(text()).toBe("")
    expect(tab.reloads).toBe(1)
  })

  it("does not leave an app without its stylesheet on screen, nor load it for ever", () => {
    let loads = 0
    for (; loads < 20; loads++) {
      tab.load()
      tab.missing("LINK", "/assets/index-a.css", "stylesheet")
      tab.emit("inline-shown")
      expect(text()).not.toBe("")
      const before = tab.reloads
      vi.advanceTimersByTime(30_000)
      if (tab.reloads === before) break
    }
    expect(loads).toBe(7)
  })

  it("leaves everything else alone: a preload, another origin, a file outside the build", () => {
    tab.load()
    tab.missing("LINK", "/assets/signals-a.js", "modulepreload")
    tab.missing("SCRIPT", "https://elsewhere.test/assets/x.js")
    tab.missing("LINK", "/icon.png", "icon")
    vi.advanceTimersByTime(600_000)
    expect(text()).toBe("")
    expect(tab.reloads).toBe(0)
  })

  it("waits for the network when there is none", () => {
    tab.load()
    tab.online = false
    tab.missing("SCRIPT", "/assets/index-a.js")
    vi.advanceTimersByTime(600_000)
    expect(tab.reloads).toBe(0)
    expect(text()).toContain("Inline couldn't load.")
    tab.online = true
    tab.emit("online")
    expect(tab.reloads).toBe(1)
  })

  it("does not load a page with no network when it went away meanwhile", () => {
    tab.load()
    tab.missing("SCRIPT", "/assets/index-a.js")
    tab.online = false
    vi.advanceTimersByTime(600_000)
    expect(tab.reloads).toBe(0)
    expect(text()).toContain("Inline couldn't load.")
  })

  it("does not load again on its own when it cannot count", () => {
    tab.load()
    tab.storage = false
    tab.missing("SCRIPT", "/assets/index-a.js")
    vi.advanceTimersByTime(600_000)
    expect(tab.reloads).toBe(0)
    expect(text()).toContain("Inline couldn't load.")
  })
})
