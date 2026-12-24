// @vitest-environment happy-dom
import { createFakePlatform } from "@inline/platform/testing"
import { mount, update, type Mounted } from "@inline/reactive/solid/testing"
import type { SettingsPage } from "@inline/view"
import { afterEach, expect, it } from "vitest"
import { memoryPreferencesStorage, PreferencesStore, SettingsView, type SettingsViewProps } from "."

let mounted: Mounted | undefined
afterEach(() => {
  mounted?.unmount()
  mounted = undefined
  document.body.replaceChildren()
})

const show = (onClearCachedMedia?: () => void) => {
  const props = {
    page: "data" as SettingsPage,
    onNavigate: () => {},
    // Only the Appearance page reads it.
    appearance: {} as SettingsViewProps["appearance"],
    platform: createFakePlatform().platform,
    preferences: new PreferencesStore({ storage: memoryPreferencesStorage() }),
    shortcuts: { categories: [] } as unknown as SettingsViewProps["shortcuts"],
    buildId: "b",
    ...(onClearCachedMedia ? { onClearCachedMedia } : {}),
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
  show(() => void cleared++)
  update(() => button()!.click())
  expect(cleared).toBe(1)
  search("clear cached")
  expect(document.body.textContent).toContain("1 setting")
})
