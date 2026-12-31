// @vitest-environment happy-dom
/**
 * The find bar over a real `FindInChatModel` and a fake source: it mounts on
 * open, the field drives the query through input events, the previews list
 * the matches, and stepping updates two rows without running a component.
 * Escape on a bar button closes. No untracked-read reports from Solid.
 */
import type { FindInChatHit } from "@inline/core-protocol"
import type { ChatID, MessageID, UserID } from "@inline/ids"
import { manualTime } from "@inline/reactive"
import { mount, update, type Mounted } from "@inline/reactive/solid/testing"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { FindBar } from "./FindBar"
import { FindInChatModel } from "./find-model"
import type { FindCount, FindInChatSource, FindPage } from "./find-source"

// StyleX is compiled by the app's build, not by Vitest: a stand-in whose classes name the styles applied.

const hit = (n: number): FindInChatHit => ({
  messageId: String(n) as MessageID,
  fromId: "2" as UserID,
  date: 1_700_000_000 + n,
  out: false,
  text: `please deploy build ${n}`,
  ranges: [[7, 13]],
  cursor: `c${n}`,
})

const microtasks = async (rounds = 10) => {
  for (let i = 0; i < rounds; i++) await Promise.resolve()
}

let mounted: Mounted | undefined
let model: FindInChatModel | undefined
let reports: string[] = []

beforeEach(() => {
  reports = []
  const record = (...args: unknown[]) => void reports.push(args.map(String).join(" "))
  vi.spyOn(console, "warn").mockImplementation(record)
  vi.spyOn(console, "error").mockImplementation(record)
})

afterEach(() => {
  mounted?.unmount()
  mounted = undefined
  model?.dispose()
  model = undefined
  vi.restoreAllMocks()
  expect(reports).toEqual([])
})

const setup = (sender?: Parameters<typeof FindBar>[0]["sender"]) => {
  const time = manualTime()
  const page: FindPage = { hits: [hit(10), hit(9), hit(8)], hasOlder: false, indexComplete: true, truncated: false }
  const source: FindInChatSource = {
    find: () => Promise.resolve(page),
    count: () => Promise.resolve<FindCount>({ count: 3, capped: false, indexComplete: true }),
  }
  const find = new FindInChatModel({ chatId: "42" as ChatID, source, clock: time, jump: () => {} })
  model = find
  mounted = mount(() => <FindBar model={find} platform={{ os: "mac" } as never} now={() => 1_700_000_100_000} {...(sender ? { sender } : {})} />)
  return { find, time }
}

const input = () => mounted!.container.querySelector<HTMLInputElement>('input[aria-label="Search in chat"]')
const options = () => Array.from(mounted!.container.querySelectorAll("[role=option]"))

describe("FindBar", () => {
  it("renders nothing while closed, and the field once open", () => {
    const { find } = setup()
    expect(input()).toBeNull()
    update(() => find.open())
    expect(input()).not.toBeNull()
    update(() => find.close())
    expect(input()).toBeNull()
  })

  it("searches what is typed, lists the matches, and steps through them in place", async () => {
    const { find, time } = setup()
    update(() => find.open())
    const field = input()!
    update(() => {
      field.value = "deploy"
      field.dispatchEvent(new Event("input", { bubbles: true }))
    })
    expect(find.query.peek()).toBe("deploy")
    update(() => time.advance(120))
    await microtasks()
    update(() => {})
    expect(options()).toHaveLength(3)
    expect(options()[0]?.querySelector("mark")?.textContent).toBe("deploy")
    const selected = () => options().filter((option) => option.getAttribute("aria-selected") === "true")
    expect(selected()).toEqual([options()[0]])

    const rows = options()
    // The arrows move through the list while it shows (the field's key handling).
    update(() => field.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true })))
    expect(selected()).toEqual([rows[1]])
    expect(options()).toEqual(rows)

    // Next hides the list and shows the match in the chat.
    update(() => find.next())
    expect(options()).toHaveLength(0)
  })

  it("draws your own messages with your picture's letter, not one of the word You", async () => {
    const { find, time } = setup(() => ({ name: "You", avatarName: "Nora Lind", seed: "nora" }))
    update(() => find.open())
    update(() => {
      input()!.value = "deploy"
      input()!.dispatchEvent(new Event("input", { bubbles: true }))
    })
    update(() => time.advance(120))
    await microtasks()
    update(() => {})
    expect(options()[0]!.textContent).toMatch(/^N.*You/)
  })

  it("Next Match keeps the focus at the last match, so the keyboard is not thrown out of the bar", async () => {
    const { find, time } = setup()
    update(() => find.open())
    const next = () => mounted!.container.querySelector<HTMLButtonElement>('button[aria-label^="Next Match"]')!
    // With nothing to search for it is no stop for Tab.
    expect(next().disabled).toBe(true)
    update(() => {
      input()!.value = "deploy"
      input()!.dispatchEvent(new Event("input", { bubbles: true }))
    })
    update(() => time.advance(120))
    await microtasks()
    update(() => {})
    expect([next().disabled, next().getAttribute("aria-disabled")]).toEqual([false, null])
    for (let press = 0; press < 4; press++) update(() => next().click())
    expect(find.canGoOlder.peek()).toBe(false)
    expect([next().disabled, next().getAttribute("aria-disabled")]).toEqual([false, "true"])
  })

  it("closes on Escape from a bar button", () => {
    const { find } = setup()
    update(() => find.open())
    const button = mounted!.container.querySelector<HTMLButtonElement>('button[aria-label="Close Search (Esc)"]')!
    update(() => button.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })))
    expect(find.isOpen.peek()).toBe(false)
  })

  it("waits for an input method's word: no search for half of it, and its keys do nothing here", () => {
    const { find } = setup()
    update(() => find.open())
    const field = input()!
    const fire = (event: Event) => update(() => field.dispatchEvent(event))
    fire(new CompositionEvent("compositionstart", { bubbles: true }))
    field.value = "ni"
    fire(new InputEvent("input", { bubbles: true }))
    expect(find.query.peek()).toBe("")
    // Some browsers say nothing of the composition on the key itself.
    const enter = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })
    fire(enter)
    expect(enter.defaultPrevented).toBe(false)
    field.value = "\u4f60"
    fire(new CompositionEvent("compositionend", { bubbles: true }))
    expect(find.query.peek()).toBe("\u4f60")
  })

  it("stays open when Escape cancels an input method's word, also in Safari, where the key comes after it", () => {
    const { find } = setup()
    update(() => find.open())
    const field = mounted!.container.querySelector("input")!
    for (const init of [{ isComposing: true, keyCode: 229 }, { keyCode: 229 }]) {
      update(() => field.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true, ...init })))
      expect(find.isOpen.peek()).toBe(true)
    }
  })
})
