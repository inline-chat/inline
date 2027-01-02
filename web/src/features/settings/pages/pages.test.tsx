// @vitest-environment happy-dom
/** What the controls on the settings pages change: Sign Out and its question, downloads, diagnostics, and the choices on General. */
import { userId, type UserID } from "@inline/ids"
import { signal } from "@inline/reactive"
import { createFakePlatform } from "@inline/platform/testing"
import { mount, update, type Mounted } from "@inline/reactive/solid/testing"
import type { SettingsPage } from "@inline/view"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { PreferencesStore, SettingsView, type SettingsAccount, type SettingsViewProps } from ".."
import { alertDialog, button, press, watchConsole } from "../../../app/test-view"
import { NotificationSwitch } from "../../notifications"
import { fakeAccount, fakeCachedMedia, settingsProps } from "../test-props"

let mounted: Mounted | undefined
let watched: ReturnType<typeof watchConsole>
let preferences: PreferencesStore

beforeEach(() => {
  watched = watchConsole()
  preferences = new PreferencesStore()
})
afterEach(() => {
  mounted?.unmount()
  mounted = undefined
  document.body.replaceChildren()
  watched.check()
})

const show = (page: SettingsPage, extra: Partial<SettingsViewProps> = {}) => {
  const props = settingsProps(page, { preferences, ...extra })
  mounted = mount(() => <SettingsView {...props} />)
}
const item = (id: string) => document.querySelector<HTMLElement>(`[data-settings-item="${id}"]`)!

describe("Sign Out", () => {
  const open = (signOut: SettingsAccount["signOut"], pendingCount = 0) =>
    show("account", { account: fakeAccount({ signOut }), pendingCount: signal(pendingCount) })

  it("asks first, and Cancel stays signed in", () => {
    const signOut = vi.fn()
    open(signOut)
    press("Sign Out…")
    expect(alertDialog()?.textContent).toContain("Sign Out?")
    press("Cancel", alertDialog()!)
    expect(alertDialog()).toBeNull()
    expect(signOut).not.toHaveBeenCalled()
  })

  it("signs out once, saying so until it is done, also when it fails", async () => {
    let finish!: (error?: Error) => void
    const signOut = vi.fn(() => new Promise<void>((resolve, reject) => (finish = (error) => (error ? reject(error) : resolve()))))
    open(signOut)
    for (const error of [undefined, new Error("offline")]) {
      press("Sign Out…")
      press("Sign Out", alertDialog()!)
      await vi.waitFor(() => expect(signOut).toHaveBeenCalled())
      for (const name of ["Signing Out…", "Cancel"]) expect(button(name, alertDialog()!).getAttribute("aria-disabled")).toBe("true")
      expect(signOut).toHaveBeenCalledOnce()
      signOut.mockClear()
      finish(error)
      await vi.waitFor(() => {
        update(() => {})
        expect(alertDialog()).toBeNull()
      })
    }
  })

  it("says how many messages would be lost", () => {
    open(() => {}, 3)
    press("Sign Out…")
    expect(alertDialog()?.textContent).toContain("3")
  })
})

describe("General", () => {
  it("the send key is the one chosen", () => {
    show("general")
    const options = () => [...item("sendMessages").querySelectorAll<HTMLInputElement>('input[type="radio"]')]
    const chosen = () => options().findIndex((option) => option.checked)
    const before = preferences.sendKey.peek()
    const first = chosen()
    update(() => options()[1 - first]!.click())
    expect(preferences.sendKey.peek()).not.toBe(before)
    expect(chosen()).toBe(1 - first)
    update(() => options()[first]!.click())
    expect(preferences.sendKey.peek()).toBe(before)
  })

  it("the switches turn what they name on and off", () => {
    show("general")
    for (const [id, value] of [
      ["checkSpelling", preferences.spellCheck],
      ["replyThreadsInSidePane", preferences.replyThreadsInSidePane],
    ] as const) {
      const toggle = item(id).querySelector<HTMLElement>('[role="switch"], input')!
      const before = value.peek()
      update(() => toggle.click())
      expect(value.peek(), id).toBe(!before)
      update(() => toggle.click())
      expect(value.peek(), id).toBe(before)
    }
  })
})

describe("Data & Storage", () => {
  it("says whether this browser keeps the chats, and asks where a person has to allow it", async () => {
    show("data", { platform: createFakePlatform({ persisted: true }).platform })
    expect(item("keptOnDevice").textContent).toContain("Kept until you sign out")
    expect(item("keptOnDevice").querySelector("button")).toBeNull()
    mounted?.unmount()
    show("data", { platform: createFakePlatform({ persisted: false }).platform })
    expect(item("keptOnDevice").textContent).toContain("This browser may remove them")
    expect(item("keptOnDevice").querySelector("button")).toBeNull()
    mounted?.unmount()
    show("data", { platform: createFakePlatform({ persisted: false, persistencePrompt: "granted" }).platform })
    press("Keep Them")
    await vi.waitFor(() => {
      update(() => {})
      expect(item("keptOnDevice").textContent).toContain("Kept until you sign out")
    })
    expect(item("keptOnDevice").querySelector("button")).toBeNull()
  })

  it("clears what was downloaded, and has nothing to clear then", async () => {
    show("data", { cachedMedia: fakeCachedMedia(2_500_000) })
    expect(item("downloadedMedia").textContent).toContain("2.5 MB")
    press("Clear")
    await vi.waitFor(() => {
      update(() => {})
      expect(item("downloadedMedia").textContent).toContain("None")
    })
    expect(button("Clear").getAttribute("aria-disabled")).toBe("true")
  })

  it("keeps the size that is chosen", () => {
    const cachedMedia = fakeCachedMedia()
    show("data", { cachedMedia })
    const options = [...item("maximumSize").querySelectorAll<HTMLInputElement>('input[type="radio"]')]
    expect(options.findIndex((option) => option.checked)).toBe(2)
    update(() => options[0]!.click())
    expect(cachedMedia.usage.peek()?.limitBytes).toBe(250_000_000)
  })

  it("says so where this browser keeps none", () => {
    const cachedMedia = fakeCachedMedia()
    cachedMedia.usage.set(undefined)
    cachedMedia.unavailable.set(true)
    show("data", { cachedMedia })
    expect(item("downloadedMedia").textContent).toContain("Not available in this browser")
    expect(item("downloadedMedia").querySelector("button")).toBeNull()
  })
})

describe("Notifications", () => {
  const open = (options: Parameters<typeof createFakePlatform>[0] = {}, needsHomeScreen = false) => {
    const { platform, notifications } = createFakePlatform({ notificationPermission: "default", ...options })
    const notificationSwitch = new NotificationSwitch({ notifications: platform.notifications, account: signal<UserID | undefined>(userId("1")), needsHomeScreen })
    show("notifications", { platform, notificationSwitch })
    return { notifications, notificationSwitch }
  }
  const toggle = (id: string) => item(id).querySelector<HTMLButtonElement>('[role="switch"]')!
  const state = (id: string) => [toggle(id).getAttribute("aria-checked"), toggle(id).disabled]
  const pressAndWait = async () => {
    update(() => toggle("showNotifications").click())
    await Promise.resolve()
    await Promise.resolve()
    update(() => {})
  }

  it("is one switch, off, that asks the browser as it is turned on; sounds wait for it", async () => {
    const { notifications } = open()
    expect(notifications.permissionRequests).toBe(0)
    expect([state("showNotifications"), state("notificationSounds"), state("appBadge")]).toEqual([["false", false], ["true", true], ["true", false]])
    await pressAndWait()
    expect(notifications.permissionRequests).toBe(1)
    expect([state("showNotifications"), state("notificationSounds")]).toEqual([["true", false], ["true", false]])
    await pressAndWait()
    expect([state("showNotifications"), state("notificationSounds")]).toEqual([["false", false], ["true", true]])
  })

  it("is off where the browser already allows them", () => {
    open({ notificationPermission: "granted" })
    expect(state("showNotifications")).toEqual(["false", false])
  })

  it("stays off when the browser refuses, and says what to do", async () => {
    open({ permissionAnswer: "denied" })
    await pressAndWait()
    expect(state("showNotifications")).toEqual(["false", true])
    expect(item("showNotifications").textContent).toContain("This browser blocks notifications from Inline.")
  })

  it("in a Safari tab on an iPhone, says that it needs Inline on the Home Screen", () => {
    open({ notificationsAvailable: false }, true)
    expect(state("showNotifications")).toEqual(["false", true])
    expect(item("showNotifications").textContent).toContain("notifications need Inline on the Home Screen")
  })
})

describe("About", () => {
  it.each([
    [true, "Copied"],
    [false, "Couldn't copy"],
  ])("says whether the diagnostics were copied (%s)", async (worked, words) => {
    show("updates", { copyDiagnostics: async () => worked })
    press("Copy Diagnostics")
    await vi.waitFor(() => {
      update(() => {})
      expect(item("version").textContent).toContain(words)
    })
  })
})

describe("Message Style", () => {
  it("is Bubble until Minimal is picked, and the sample over it follows", () => {
    const props = settingsProps("appearance", { preferences })
    mounted = mount(() => <SettingsView {...props} />)
    const sample = () => document.querySelector('[aria-label="Sample messages"]')!.textContent
    const checked = () => [...item("messageStyle").querySelectorAll("input")].map((input) => input.checked)
    expect(checked()).toEqual([true, false])
    expect(sample()).not.toContain("Ada")
    update(() => [...item("messageStyle").querySelectorAll("input")][1]!.click())
    expect(props.appearance.messageStyle.peek()).toBe("minimal")
    expect(checked()).toEqual([false, true])
    expect(sample()).toContain("Ada")
  })
})
