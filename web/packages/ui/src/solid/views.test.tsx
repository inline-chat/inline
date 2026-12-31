// @vitest-environment happy-dom
/**
 * The views render their controllers' state, keep rows keyed by id, and read
 * props and signals only where they render (no untracked-read reports).
 */
import { signal } from "@inline/reactive"
import { attach } from "@inline/reactive/solid"
import { mount, update, type Mounted } from "@inline/reactive/solid/testing"
import { createSignal, flush, Show } from "solid-js"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { DialogController } from "../dialog/controller"
import { createManualClock } from "../foundations/clock"
import { ListboxController, type ListboxOption } from "../listbox/controller"
import { MenuController, type MenuEntry } from "../menu/controller"
import { SplitViewController } from "../split-view/controller"
import { TabsController } from "../tabs/controller"
import { ToastQueue } from "../toast/controller"
import { ContextMenuController } from "../context-menu/controller"
import { PopoverController } from "../popover/controller"
import { AppearanceController } from "../theme/controller"
import { memoryAppearanceStorage } from "../theme/storage"
import { fakeBinding, fakeMatchMedia } from "../theme/testing"
import { ToggleController } from "../toggle/controller"
import {
  AppearanceSwitch,
  LineSpacingControl,
  SegmentedControl,
  TextSizeStepper,
  ThemeSwatchGrid,
} from "./Appearance"
import { holdWhileBusy } from "./busy"
import { Button, IconButton } from "./Button"
import { Listbox, Tabs } from "./Collections"
import { SplitView, ToastRegion } from "./Controls"
import { Avatar, Badge, Progress } from "./Display"
import { Kbd } from "./Kbd"
import { MenuContent } from "./Menu"
import { Dialog, PopoverContent } from "./Overlays"
import { Switch } from "./Switch"
import { TextField } from "./TextField"

// StyleX is compiled away in the app; here its runtime calls stand in as no-ops.
vi.mock("@stylexjs/stylex", () => {
  const token: object = new Proxy(() => token, {
    get: (_target, key) => (key === Symbol.toPrimitive ? () => "var(--token)" : token),
    apply: () => token,
  })
  return {
    create: (styles: object) => styles,
    attrs: () => ({}),
    props: () => ({}),
    keyframes: () => "keyframes",
    defineVars: () => token,
    defineConsts: () => token,
    createTheme: () => ({}),
    firstThatWorks: (...values: unknown[]) => values[0],
  }
})

let mounted: Mounted | undefined
let reports: string[] = []

beforeEach(() => {
  reports = []
  const record = (...args: unknown[]) => {
    reports.push(args.map(String).join(" "))
  }
  vi.spyOn(console, "warn").mockImplementation(record)
  vi.spyOn(console, "error").mockImplementation(record)
})

afterEach(() => {
  mounted?.unmount()
  mounted = undefined
  vi.restoreAllMocks()
  expect(reports).toEqual([])
})

const show = (view: Parameters<typeof mount>[0]): HTMLElement => {
  mounted = mount(view)
  return mounted.container
}

describe("a busy form", () => {
  it("keeps the focus, and neither a press nor Return does anything until it is done", () => {
    const [busy, setBusy] = createSignal(false)
    let sent = 0
    let pressed = 0
    mounted = mount(() => (
      <form
        onSubmit={(event) => {
          event.preventDefault()
          sent += 1
        }}
      >
        <TextField label="Name" name="name" busy={busy()} />
        <Button type="submit" busy={busy()}>
          Save
        </Button>
        <Button busy={busy()} onClick={() => (pressed += 1)}>
          Cancel
        </Button>
      </form>
    ))
    const input = document.querySelector("input")!
    const [save, cancel] = document.querySelectorAll("button")
    const send = () => (save!.click(), cancel!.click())
    input.focus()
    send()
    expect([sent, pressed]).toEqual([1, 1])
    setBusy(true)
    flush()
    expect(document.activeElement).toBe(input)
    expect([input.readOnly, input.disabled, input.getAttribute("aria-disabled")]).toEqual([true, false, "true"])
    expect([save!.disabled, save!.getAttribute("aria-disabled")]).toEqual([false, "true"])
    send()
    expect([sent, pressed]).toEqual([1, 1])
    setBusy(false)
    flush()
    send()
    expect([sent, pressed]).toEqual([2, 2])
    expect([input.readOnly, input.hasAttribute("aria-disabled")]).toEqual([false, false])
  })
})

describe("Dialog", () => {
  it("keeps what it shows, and the focus in it, when a part of its body or footer comes or goes", () => {
    const [more, setMore] = createSignal(false)
    const controller = new DialogController({ label: "Ask" })
    mounted = mount(() => (
      <Dialog controller={controller} title="Ask" footer={<>{more() ? <i /> : null}<button type="button">Go</button></>}>
        <input name="first" />
        <Show when={more()}>
          <input name="second" />
        </Show>
      </Dialog>
    ))
    update(() => controller.open())
    const first = document.querySelector("input")!
    const go = [...document.querySelectorAll("button")].at(-1)!
    first.focus()
    for (const on of [true, false]) {
      setMore(on)
      flush()
      expect(document.querySelectorAll("input")).toHaveLength(on ? 2 : 1)
      expect(document.querySelector("input")).toBe(first)
      expect([...document.querySelectorAll("button")].at(-1)).toBe(go)
      expect(document.activeElement).toBe(first)
    }
    update(() => controller.dispose())
  })
})

describe("a busy select, radio or checkbox", () => {
  it("keeps the focus and its value: presses, Return and the arrows wait until it is done, Tab and shortcuts do not", () => {
    const [busy, setBusy] = createSignal(false)
    const chosen: string[] = []
    mounted = mount(() => (
      <>
        <select ref={attach(holdWhileBusy)} aria-disabled={busy() ? "true" : undefined}>
          <option>Home</option>
        </select>
        <input type="radio" ref={attach(holdWhileBusy)} aria-disabled={busy() ? "true" : undefined} onChange={() => chosen.push("radio")} />
        <input type="checkbox" ref={attach(holdWhileBusy)} aria-disabled={busy() ? "true" : undefined} onChange={() => chosen.push("checkbox")} />
      </>
    ))
    const select = document.querySelector("select")!
    const [radio, checkbox] = document.querySelectorAll("input")
    /** Whether the browser would go on with it. */
    const goesOn = (event: Event) => select.dispatchEvent(event)
    const press = () => goesOn(new MouseEvent("mousedown", { bubbles: true, cancelable: true }))
    const key = (key: string, init: KeyboardEventInit = {}) => goesOn(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init }))
    expect([press(), key("ArrowDown"), key("Enter")]).toEqual([true, true, true])
    select.focus()
    setBusy(true)
    flush()
    expect(document.activeElement).toBe(select)
    expect([press(), key("ArrowDown"), key("h"), key("Enter")]).toEqual([false, false, false, false])
    expect([key("Tab"), key("Escape"), key("k", { metaKey: true })]).toEqual([true, true, true])
    radio!.click()
    checkbox!.click()
    expect([radio!.checked, checkbox!.checked, chosen]).toEqual([false, false, []])
    setBusy(false)
    flush()
    radio!.click()
    checkbox!.click()
    expect(chosen).toEqual(["radio", "checkbox"])
  })
})

describe("IconButton", () => {
  it("leaves focus where it is when the mouse presses it", () => {
    mounted = mount(() => <IconButton label="More" icon={<i />} />)
    const press = new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 })
    mounted.container.querySelector("button")!.dispatchEvent(press)
    expect(press.defaultPrevented).toBe(true)
  })
})

describe("Menu", () => {
  it("keeps an item's element when the entries are rebuilt", () => {
    const bold = signal(false)
    const entries = (): MenuEntry[] => [
      { type: "item", id: "cut", label: "Cut", shortcut: "⌘X" },
      { type: "separator", id: "sep" },
      { type: "checkbox", id: "bold", label: "Bold", checked: bold.get() },
      { type: "submenu", id: "more", label: "More", items: [{ type: "item", id: "huge", label: "Huge" }] },
    ]
    const menu = new MenuController({ items: entries, clock: createManualClock() })
    const root = show(() => <MenuContent menu={menu} />)
    expect(root.querySelector("[popover]")).toBeNull()
    update(() => menu.open({ focus: false }))
    const item = (id: string) => root.querySelector<HTMLElement>(`#${CSS.escape(menu.itemDomId(id))}`)
    const boldItem = item("bold")
    expect(boldItem?.getAttribute("role")).toBe("menuitemcheckbox")
    expect(boldItem?.querySelector("svg")).toBeNull()
    expect(item("cut")?.textContent).toBe("Cut⌘X")
    expect(item("sep")?.getAttribute("role")).toBe("separator")

    update(() => bold.set(true))
    expect(item("bold")).toBe(boldItem)
    expect(boldItem?.querySelector("svg")).not.toBeNull()
    expect(boldItem?.getAttribute("aria-checked")).toBe("true")

    update(() => menu.close())
    expect(root.querySelector("[popover]")).toBeNull()
    menu.dispose()
  })
})

describe("Listbox", () => {
  it("renders rows by id and updates only the selected ones", () => {
    const items = signal<readonly ListboxOption[]>([
      { id: "a", label: "Alpha" },
      { id: "b", label: "Beta" },
    ])
    const listbox = new ListboxController({ items: () => items.get(), selectionMode: "single" })
    const root = show(() => <Listbox controller={listbox} />)
    const rows = () => Array.from(root.querySelectorAll<HTMLElement>("[role=option]"))
    expect(rows().map((row) => row.textContent)).toEqual(["Alpha", "Beta"])
    const [first, second] = rows()

    update(() => listbox.selectWithModifiers("b"))
    expect(second?.getAttribute("aria-selected")).toBe("true")
    // A new object under the same id updates the row in place.
    update(() => items.set([{ id: "a", label: "Alpha" }, { id: "b", label: "Bravo" }]))
    expect(rows()).toEqual([first, second])
    expect(second?.textContent).toBe("Bravo")
  })
})

describe("Tabs", () => {
  it("renders the selected panel only", () => {
    const tabs = [
      { id: "one", label: "One" },
      { id: "two", label: "Two" },
    ]
    const controller = new TabsController({ tabs: () => tabs })
    const renderPanel = vi.fn((id: string) => <p>Panel {id}</p>)
    const root = show(() => <Tabs controller={controller} tabs={tabs} renderPanel={renderPanel} />)
    expect(root.querySelectorAll("[role=tab]")).toHaveLength(2)
    expect(root.textContent).toContain("Panel one")
    expect(root.textContent).not.toContain("Panel two")
    update(() => controller.select("two"))
    expect(root.textContent).toContain("Panel two")
    expect(root.textContent).not.toContain("Panel one")
    expect(renderPanel.mock.calls.map(([id]) => id)).toEqual(["one", "two"])
  })
})

describe("SplitView", () => {
  it("renders each pane once with a separator between", () => {
    const split = new SplitViewController({ panes: [{ id: "side", size: 200 }, { id: "main", flex: true }] })
    let created = 0
    const Pane = (props: { name: string }) => {
      created += 1
      return <div>{props.name}</div>
    }
    const root = show(() => (
      <SplitView
        controller={split}
        panes={[
          { id: "side", content: <Pane name="side" /> },
          { id: "main", content: <Pane name="main" /> },
        ]}
      />
    ))
    expect(created).toBe(2)
    expect(root.textContent).toBe("sidemain")
    expect(root.querySelectorAll("[role=separator]")).toHaveLength(1)
  })
})

describe("ToastRegion", () => {
  it("keeps what an action says in its toast's own place", () => {
    const queue = new ToastQueue({ clock: createManualClock() })
    const root = show(() => <ToastRegion queue={queue} />)
    update(() => {
      queue.show({ id: "a", title: "Turning on", action: { label: "Undo", onAction: () => void queue.show({ id: "a", title: "Canceled" }) } })
    })
    update(() => [...root.querySelectorAll("button")].find((button) => button.textContent === "Undo")!.click())
    expect(queue.toasts.peek().map((toast) => toast.title)).toEqual(["Canceled"])
    expect(root.querySelector("li")?.textContent).toContain("Canceled")
    queue.dispose()
  })

  it("shows and dismisses toasts", () => {
    const queue = new ToastQueue({ clock: createManualClock() })
    const root = show(() => <ToastRegion queue={queue} />)
    let id = ""
    update(() => {
      id = queue.show({ title: "Saved", description: "All good", action: { label: "Undo", onAction: () => {} } })
    })
    expect(root.querySelector("[role=status]")?.textContent).toBe("SavedAll good")
    expect(root.textContent).toContain("Undo")
    update(() => queue.dismiss(id))
    expect(root.querySelector("li")).toBeNull()
    queue.dispose()
  })
})

describe("Form controls", () => {
  it("TextField wires its label, description and error", () => {
    const [error, setError] = createSignal<string | undefined>(undefined)
    const root = show(() => <TextField label="Name" description="Shown to others" error={error()} describedBy="extra" />)
    const input = root.querySelector("input")!
    const label = root.querySelector("label")!
    expect(label.getAttribute("for")).toBe(input.id)
    expect(input.getAttribute("aria-describedby")).toBe(`${input.id}-description extra`)
    expect(input.getAttribute("aria-invalid")).toBeNull()
    setError("Required")
    flush()
    expect(input.getAttribute("aria-invalid")).toBe("true")
    expect(input.getAttribute("aria-describedby")).toBe(`${input.id}-description ${input.id}-error extra`)
    expect(root.textContent).toContain("Required")
  })

  it("SegmentedControl reports a change and follows its value", () => {
    const [value, setValue] = createSignal<"a" | "b">("a")
    const onChange = vi.fn((next: "a" | "b") => setValue(next))
    const options = [
      { value: "a" as const, label: "A" },
      { value: "b" as const, label: "B" },
    ]
    const root = show(() => <SegmentedControl label="Pick" options={options} value={value()} onChange={onChange} />)
    const radios = Array.from(root.querySelectorAll("input"))
    expect(radios.map((radio) => radio.checked)).toEqual([true, false])
    expect(radios[0]?.name).toBe(radios[1]?.name)
    radios[1]!.checked = true
    radios[1]!.dispatchEvent(new Event("change", { bubbles: true }))
    flush()
    expect(onChange).toHaveBeenCalledWith("b")
    expect(radios.map((radio) => radio.checked)).toEqual([false, true])
  })

  it("Dialog renders a body and footer only when given", () => {
    const controller = new DialogController()
    const root = show(() => (
      <>
        <Dialog controller={controller} title="Empty" />
        <Dialog controller={controller} title="Full" description="More" footer={<button type="button">OK</button>}>
          <p>Body</p>
        </Dialog>
      </>
    ))
    const [empty, full] = Array.from(root.querySelectorAll("dialog"))
    expect(empty?.querySelector("footer")).toBeNull()
    expect(empty?.querySelector("p")).toBeNull()
    expect(full?.querySelector("footer")?.textContent).toBe("OK")
    expect(full?.textContent).toContain("Body")
    expect(full?.textContent).toContain("More")
  })

  it("Display primitives render their values", () => {
    const [count, setCount] = createSignal(5)
    const root = show(() => (
      <>
        <Kbd keys={["⌘", "⌘", "K"]} />
        <Badge count={count()} max={9} />
        <Progress label="Upload" value={0.5} />
      </>
    ))
    expect(root.querySelectorAll("kbd kbd")).toHaveLength(3)
    expect(root.textContent).toContain("5")
    setCount(12)
    flush()
    expect(root.textContent).toContain("9+")
    expect(root.querySelector("[role=progressbar]")?.getAttribute("aria-valuenow")).toBe("50")
  })
})

describe("Appearance", () => {
  it("renders the controller's settings and follows them", () => {
    const controller = new AppearanceController({ storage: memoryAppearanceStorage({}), binding: fakeBinding, matchMedia: fakeMatchMedia(false) })
    const root = show(() => (
      <>
        <AppearanceSwitch controller={controller} />
        <ThemeSwatchGrid controller={controller} />
        <TextSizeStepper controller={controller} />
        <LineSpacingControl controller={controller} />
      </>
    ))
    const checked = (label: string) =>
      root.querySelector(`[aria-label="${label}"]`)?.querySelector<HTMLInputElement>("input:checked")?.parentElement?.textContent
    expect(checked("Appearance")).toBe("Auto")
    const size = () => root.querySelector("output")?.textContent
    const before = size()
    update(() => controller.increaseTextSize())
    expect(size()).not.toBe(before)
    update(() => controller.setAppearance("dark"))
    expect(checked("Appearance")).toBe("Dark")
    update(() => controller.setTheme("sunset"))
    const swatch = root.querySelector('[aria-label="Theme"] input:checked + [data-theme]')
    expect(swatch?.getAttribute("data-theme")).toBe("sunset")
    expect(swatch?.getAttribute("data-appearance")).toBe("dark")
  })
})

describe("TextSizeStepper", () => {
  it("keeps the focus at the smallest and largest size: a button with nothing left to do is not disabled", () => {
    const controller = new AppearanceController({ storage: memoryAppearanceStorage({}), binding: fakeBinding, matchMedia: fakeMatchMedia(false) })
    const root = show(() => <TextSizeStepper controller={controller} />)
    const bigger = root.querySelector<HTMLButtonElement>('[aria-label="Make Text Bigger"]')!
    for (let press = 0; press < 30; press++) update(() => bigger.click())
    expect(controller.canIncreaseTextSize.peek()).toBe(false)
    expect([bigger.disabled, bigger.getAttribute("aria-disabled")]).toEqual([false, "true"])
  })
})

describe("Switch, Popover, context menu and display", () => {
  it("render without untracked reads and follow their controllers", () => {
    const toggle = new ToggleController()
    const popover = new PopoverController()
    const context = new ContextMenuController({ items: [] })
    const [src, setSrc] = createSignal<string | undefined>(undefined)
    const root = show(() => (
      <>
        <Switch controller={toggle} label="Wrap" />
        <PopoverContent controller={popover}>Hi</PopoverContent>
        <MenuContent menu={context.menu} />
        <Avatar name="Ada Lovelace" src={src()} />
      </>
    ))
    expect(root.querySelector('[role="img"]')?.textContent).toBe("A")
    setSrc("https://example.com/a.png")
    flush()
    expect(root.querySelector("img")?.getAttribute("src")).toBe("https://example.com/a.png")
    update(() => toggle.toggle())
    expect(root.querySelector("[role=switch]")?.getAttribute("aria-checked")).toBe("true")
    context.dispose()
  })

  it("an avatar reads a photo's pixels only when it isn't told whether the photo is transparent", () => {
    const read: string[] = []
    const decode = vi.spyOn(HTMLImageElement.prototype, "decode").mockImplementation(function (this: HTMLImageElement) {
      read.push(this.src)
      return Promise.reject(new Error("no pixels here"))
    })
    const root = show(() => (
      <>
        <Avatar name="Logo" src="https://example.com/logo.png" transparent />
        <Avatar name="Photo" src="https://example.com/photo.png" transparent={false} />
        <Avatar name="Unknown" src="https://example.com/unknown.png" />
      </>
    ))
    for (const image of root.querySelectorAll("img")) image.dispatchEvent(new Event("load"))
    expect(read).toEqual(["https://example.com/unknown.png"])
    decode.mockRestore()
  })

  it("an avatar whose photo cannot be shown is the letter, until there is another photo", () => {
    const [src, setSrc] = createSignal("https://example.com/gone.png")
    const root = show(() => (
      <>
        <Avatar name="Ada" src={src()} />
        <Avatar name="Bo" src="https://example.com/gone.png" transparent={false} />
      </>
    ))
    const [ada, bo] = root.querySelectorAll('[role="img"]')
    const fail = (avatar: Element) => update(() => avatar.querySelector("img")!.dispatchEvent(new Event("error")))
    fail(bo!)
    expect(bo!.textContent).toBe("B")
    // First without the pixels, which need a server that lets them be read.
    fail(ada!)
    expect(ada!.querySelector("img")?.hasAttribute("crossorigin")).toBe(false)
    fail(ada!)
    expect(ada!.textContent).toBe("A")
    setSrc("https://example.com/new.png")
    flush()
    expect(ada!.querySelector("img")?.getAttribute("src")).toBe("https://example.com/new.png")
  })
})
