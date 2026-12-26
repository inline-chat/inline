// @vitest-environment happy-dom
/** What the controls on the settings pages change: Sign Out and its question, and the choices on General. */
import type { UserRow } from "@inline/core-protocol"
import { userId } from "@inline/ids"
import { createFakePlatform } from "@inline/platform/testing"
import { signal } from "@inline/reactive"
import { mount, update, type Mounted } from "@inline/reactive/solid/testing"
import type { SettingsPage } from "@inline/view"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { memoryPreferencesStorage, PreferencesStore, SettingsView, type SettingsAccount, type SettingsViewProps } from ".."
import { alertDialog, button, press, watchConsole } from "../../../app/test-view"

let mounted: Mounted | undefined
let watched: ReturnType<typeof watchConsole>
let preferences: PreferencesStore

beforeEach(() => {
  watched = watchConsole()
  preferences = new PreferencesStore({ storage: memoryPreferencesStorage() })
})
afterEach(() => {
  mounted?.unmount()
  mounted = undefined
  document.body.replaceChildren()
  watched.check()
})

const show = (page: SettingsPage, extra: Partial<SettingsViewProps> = {}) => {
  mounted = mount(() => (
    <SettingsView
      page={page}
      onNavigate={() => {}}
      appearance={{} as SettingsViewProps["appearance"]}
      platform={createFakePlatform().platform}
      preferences={preferences}
      shortcuts={{ categories: [] } as unknown as SettingsViewProps["shortcuts"]}
      buildId="b"
      {...extra}
    />
  ))
}

describe("Sign Out", () => {
  const open = (signOut: SettingsAccount["signOut"], pendingCount = 0) =>
    show("account", {
      account: { me: signal<UserRow | undefined>({ kind: "user", id: userId("1"), firstName: "Ada" }), deviceName: "Chrome", signOut },
      pendingCount,
    })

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
      expect(button("Signing Out…", alertDialog()!).disabled).toBe(true)
      expect(button("Cancel", alertDialog()!).disabled).toBe(true)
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
  const item = (id: string) => document.querySelector<HTMLElement>(`[data-settings-item="${id}"]`)!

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
