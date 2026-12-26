// @vitest-environment happy-dom
import type { UserRow } from "@inline/core-protocol"
import { userId } from "@inline/ids"
import { createFakePlatform } from "@inline/platform/testing"
import { signal } from "@inline/reactive"
import { mount, update, type Mounted } from "@inline/reactive/solid/testing"
import type { SettingsPage } from "@inline/view"
import { afterEach, expect, it } from "vitest"
import { memoryPreferencesStorage, PreferencesStore, SETTINGS_ITEMS, SettingsView, type SettingsViewProps } from "."

let mounted: Mounted | undefined
afterEach(() => {
  mounted?.unmount()
  mounted = undefined
  document.body.replaceChildren()
})

const show = (extra: Partial<SettingsViewProps> = {}) => {
  const props = {
    page: "data" as SettingsPage,
    onNavigate: () => {},
    // Only the Appearance page reads it.
    appearance: {} as SettingsViewProps["appearance"],
    platform: createFakePlatform().platform,
    preferences: new PreferencesStore({ storage: memoryPreferencesStorage() }),
    shortcuts: { categories: [] } as unknown as SettingsViewProps["shortcuts"],
    buildId: "b",
    ...extra,
  }
  mounted = mount(() => <SettingsView {...props} />)
}
const button = () => [...document.querySelectorAll("button")].find((item) => item.textContent?.trim() === "Clear Cached Media")
const search = (text: string) =>
  update(() => {
    const field = document.querySelector<HTMLInputElement>('input[type="search"]')!
    field.value = text
    field.dispatchEvent(new InputEvent("input", { bubbles: true }))
  })

it("has no Clear Cached Media, on the page or in search, while the app cannot clear it", () => {
  show()
  expect(document.body.textContent).toContain("Storage Usage")
  expect(document.body.textContent).not.toContain("Clear Cached Media")
  search("clear cached")
  expect(document.body.textContent).toContain("No settings match.")
})

it("clears cached media with a handler, and search finds it", () => {
  let cleared = 0
  show({ onClearCachedMedia: () => void cleared++ })
  update(() => button()!.click())
  expect(cleared).toBe(1)
  search("clear cached")
  expect(document.body.textContent).toContain("1 setting")
})

it("finds every section of the Account and Notifications pages", async () => {
  const account = {
    me: signal({ kind: "user", id: userId("1"), firstName: "Mo", username: "mo", email: "mo@example.com" } as UserRow),
    deviceName: "Chrome",
    signOut: () => {},
    profileEditor: "(controls)",
    bots: "(controls)",
    devices: "(controls)",
    privacy: { appearInGlobalSearch: "(controls)", transcribeVoiceMessages: "(controls)" },
    notificationMode: "(controls)",
    reactionNotifications: () => "(switch)",
  }
  for (const page of ["account", "notifications"] as const) {
    show({ page, account })
    const titles = [...document.querySelectorAll("section h2")].map((title) => title.textContent!)
    expect(titles.length).toBeGreaterThan(3)
    // Every row that search knows on the page is on the page.
    for (const item of SETTINGS_ITEMS.filter((item) => item.page === page)) {
      expect(document.querySelectorAll(`[data-settings-item="${item.id}"]`), item.id).toHaveLength(1)
    }
    for (const title of titles) {
      search(title)
      expect(document.body.textContent, title).not.toContain("No settings match.")
    }
    mounted!.unmount()
    document.body.replaceChildren()
  }
})
