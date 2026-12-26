// @vitest-environment happy-dom
/** Getting around in Settings: the list of pages beside a page, or taking turns with it, and the search. */
import { signal } from "@inline/reactive"
import { mount, update, type Mounted } from "@inline/reactive/solid/testing"
import type { SettingsPage } from "@inline/view"
import { afterEach, describe, expect, it, vi } from "vitest"
import { SETTINGS_ITEMS, SETTINGS_PAGES, SettingsView, type SettingsViewProps } from "."
import { settingsProps } from "./test-props"

let mounted: Mounted | undefined
const close = () => {
  mounted?.unmount()
  mounted = undefined
  document.body.replaceChildren()
}
afterEach(close)

const show = (page: SettingsPage | undefined, extra: Partial<SettingsViewProps> = {}) => {
  const props = settingsProps(page, extra)
  mounted = mount(() => <SettingsView {...props} />)
  return props
}
const link = (page: string) => document.querySelector<HTMLAnchorElement>(`nav a[data-settings-page="${page}"]`)!
const heading = () => [...document.querySelectorAll("h1")].map((title) => title.textContent)
const search = (text: string) =>
  update(() => {
    const field = document.querySelector<HTMLInputElement>('input[type="search"]')!
    field.value = text
    field.dispatchEvent(new InputEvent("input", { bubbles: true }))
  })
const press = (key: string) =>
  update(() => void document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })))
const click = (target: HTMLElement, init: MouseEventInit = {}) => {
  const event = new MouseEvent("click", { bubbles: true, cancelable: true, ...init })
  update(() => void target.dispatchEvent(event))
  return event
}

describe("the list beside the page", () => {
  it("has a link to every page, and marks the one on screen", () => {
    show(undefined)
    expect(SETTINGS_PAGES.map((page) => link(page.id).getAttribute("href"))).toEqual(SETTINGS_PAGES.map((page) => `/settings/${page.id}`))
    expect(document.querySelector('[aria-current="page"]')).toBe(link("general"))
    expect(heading()).toEqual(["General"])
    click(link("data"))
    expect(document.querySelector('[aria-current="page"]')).toBe(link("data"))
    expect(heading()).toEqual(["Data & Storage"])
  })

  it("leaves a click for a new tab to the browser", () => {
    const { page } = show("general")
    expect(click(link("data"), { metaKey: true }).defaultPrevented).toBe(false)
    expect(page.peek()).toBe("general")
  })

  it("goes through the pages with the arrows", () => {
    const { page } = show("general")
    link("general").focus()
    press("ArrowDown")
    expect(page.peek()).toBe("appearance")
    expect(document.activeElement).toBe(link("appearance"))
    press("End")
    expect(page.peek()).toBe("updates")
    press("ArrowDown")
    expect(page.peek()).toBe("updates")
    press("Home")
    expect(page.peek()).toBe("account")
  })

  it("leads back to the chats", () => {
    const onLeave = vi.fn()
    show("general", { onLeave })
    update(() => [...document.querySelectorAll("button")].find((button) => button.textContent?.trim() === "Back to Chats")!.click())
    expect(onLeave).toHaveBeenCalledOnce()
  })
})

describe("one column", () => {
  const narrow = signal(true)

  it("takes turns: the list, a page, and the list at the page it was left at", async () => {
    // From a page opened by its address, too.
    show("data", { narrow })
    update(() => document.querySelector<HTMLButtonElement>('main button[aria-label="Back to Settings"]')!.click())
    await vi.waitFor(() => expect(document.activeElement).toBe(link("data")))
    expect(heading()).toEqual(["Settings"])
    link("general").focus()
    press("ArrowDown")
    // The page would take the list's place under the arrow.
    expect(heading()).toEqual(["Settings"])
    click(link("privacy"))
    expect(document.querySelector("main h1")?.textContent).toBe("Privacy")
    update(() => document.querySelector<HTMLButtonElement>('main button[aria-label="Back to Settings"]')!.click())
    expect(document.querySelector("main")).toBeNull()
    await vi.waitFor(() => expect(document.activeElement).toBe(link("privacy")))
  })
})

describe("search", () => {
  it("goes to the row of a result, on its page", async () => {
    const { page } = show("general")
    search("clear cache")
    expect(document.body.textContent).toContain("1 setting")
    document.querySelector<HTMLInputElement>('input[type="search"]')!.focus()
    press("Enter")
    expect(page.peek()).toBe("data")
    search("zebra")
    expect(document.body.textContent).toContain("No settings match.")
  })

  it("knows only rows that are on their page, and finds every section by its title", () => {
    for (const { id } of SETTINGS_PAGES) {
      show(id)
      for (const item of SETTINGS_ITEMS.filter((item) => item.page === id)) {
        expect(document.querySelectorAll(`[data-settings-item="${item.id}"]`), item.id).toHaveLength(1)
      }
      for (const title of [...document.querySelectorAll("section h2")].map((title) => title.textContent!)) {
        search(title)
        expect(document.body.textContent, title).not.toContain("No settings match.")
      }
      close()
    }
  })
})
