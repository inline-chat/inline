// @vitest-environment happy-dom
import type { AckSummary } from "@inline/core-protocol"
import type { UserID } from "@inline/ids"
import { afterEach, describe, expect, it, vi } from "vitest"
import { nextAcks, playAckArrival } from "./ack-motion"
import { ackEntries, ackFaces, ackLabel } from "./acks"
import { MessageActionsController } from "./actions"
import * as words from "./word-at"

const by = (...ids: string[]): AckSummary => ({ mine: ids.includes("1"), userIds: ids as UserID[] })
const names: Record<string, string> = { 1: "Mo", 2: "Ada", 3: "Lin", 4: "Sam", 5: "Ava" }
const nameOf = (userId: UserID) => names[userId]

describe("who acked, in words", () => {
  it("names up to three, the viewer first, and counts the rest", () => {
    const label = (...ids: string[]) => ackLabel(by(...ids), nameOf, "1")
    expect(label("2")).toBe("Ack by Ada")
    expect(label("1", "2")).toBe("Ack by you and Ada")
    expect(label("2", "3", "4")).toBe("Ack by Ada, Lin, and Sam")
    // Mine is the newest of many: it is still named.
    expect(ackLabel({ mine: true, userIds: ["2", "3", "4", "5", "1"] as UserID[] }, nameOf, "1")).toBe("Ack by you, Ada, Lin, and 2 more")
    // People this device has no names of yet.
    expect(label("8")).toBe("Ack by 1 person")
    expect(label("8", "9")).toBe("Ack by 2 people")
    expect(label("2", "9")).toBe("Ack by Ada and 1 more")
  })

  it("shows three faces at most, then a number, and lists everybody in the menu", () => {
    expect(ackFaces(by("2", "3", "4"))).toEqual(["2", "3", "4"])
    expect(ackFaces(by("2", "3", "4", "5"))).toEqual([])
    const opened: string[] = []
    const entries = ackEntries(by("2", "3", "1", "9"), { viewerId: "1", nameOf, open: (id) => opened.push(id) })
    expect(entries.map((entry) => entry.type === "item" && entry.label)).toEqual(["You", "Ada", "Lin", "Unknown"])
    if (entries[1]?.type === "item") entries[1].onSelect?.()
    expect(opened).toEqual(["2"])
  })
})

describe("which Acks just came", () => {
  const came = (...steps: (AckSummary | undefined)[]) => {
    const shown = steps.reduce<ReturnType<typeof nextAcks> | undefined>((previous, acks) => nextAcks(previous, acks), undefined)
    return shown?.arrival && `${shown.arrival.enters ? "enters" : "joins"} ${[...shown.arrival.userIds].join()}`
  }
  it("not those a row is first drawn with, and not somebody leaving", () => {
    expect(came(by("2"))).toBeUndefined()
    expect(came(by("2", "3"), by("2"))).toBeUndefined()
    expect(came(by("2"), undefined)).toBeUndefined()
  })
  it("the first one, somebody joining, and one given again", () => {
    expect(came(undefined, by("2"))).toBe("enters 2")
    expect(came(by("2"), by("1", "2"))).toBe("joins 1")
    expect(came(undefined, by("1"), undefined, by("1"))).toBe("enters 1")
  })
  it("the server's answer to what is shown already changes nothing, so what plays goes on", () => {
    const shown = nextAcks(nextAcks(undefined, undefined), by("1"))
    expect(nextAcks(shown, by("1"))).toBe(shown)
  })
})

describe("playing an arrival", () => {
  const animate = vi.fn((..._args: unknown[]) => ({}) as Animation)
  afterEach(() => {
    animate.mockClear()
    vi.unstubAllGlobals()
  })
  const arrival = (enters: boolean) => ({ enters, userIds: new Set(["1" as UserID]) })
  const pill = () => {
    const element = document.createElement("button")
    element.innerHTML = '<svg><path d="M0 0"/></svg><span data-ack-face="2"></span><span data-ack-face="1"></span>'
    for (const part of [element, ...element.querySelectorAll("path, span")]) (part as HTMLElement).animate = function (this: Element, ...args: unknown[]) {
      return animate(this.getAttribute("data-ack-face") ?? this.tagName.toLowerCase(), ...args)
    } as never
    return element
  }
  const reduceMotion = (matches: boolean) => vi.stubGlobal("matchMedia", () => ({ matches }))
  const moved = () => animate.mock.calls.map(([part]) => part)

  it("opens the pill, draws the check and pops only the new face, once", () => {
    reduceMotion(false)
    const element = pill()
    const first = arrival(true)
    playAckArrival(element, first, { fill: "#000", ink: "#fff" }, true)
    expect(moved()).toEqual(["button", "button", "path", "1"])
    playAckArrival(element, first, { fill: "#000", ink: "#fff" }, true)
    expect(animate).toHaveBeenCalledTimes(4)
  })

  it("swells without drawing the check again when somebody joins", () => {
    reduceMotion(false)
    playAckArrival(pill(), arrival(false), { fill: "#000", ink: "#fff" }, false)
    expect(moved()).toEqual(["button", "button", "1"])
  })

  it("moves nothing for people who asked for less motion", () => {
    reduceMotion(true)
    playAckArrival(pill(), arrival(true), { fill: "#000", ink: "#fff" }, true)
    expect(moved()).toEqual(["button", "button"])
    expect(JSON.stringify(animate.mock.calls)).not.toContain("transform")
  })
})

describe("a double click", () => {
  /** A list of one row; `words` says whether the point is on them. */
  const list = (html: string, options: { enabled?: boolean; words?: boolean } = {}) => {
    const acked: string[] = []
    const controller = new MessageActionsController({
      actionsFor: () => [{ id: "ack", label: "Ack", enabled: options.enabled ?? true, run: ({ rowId }) => acked.push(rowId) }],
    })
    const element = document.createElement("div")
    element.innerHTML = `<div data-message-row="7:1">${html}</div>`
    document.body.append(element)
    vi.spyOn(words, "isOnWords").mockReturnValue(options.words ?? false)
    const detach = controller.list.attach(element)
    /** Whether the browser may still select a word there. */
    const twice = (selector: string, init: MouseEventInit = {}) => {
      const target = element.querySelector(selector)!
      const press = new MouseEvent("mousedown", { bubbles: true, cancelable: true, detail: 2, ...init })
      target.dispatchEvent(press)
      target.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, detail: 2, ...init }))
      return { acked: acked.splice(0), selects: !press.defaultPrevented }
    }
    return { controller, element, twice, detach }
  }
  afterEach(() => {
    vi.restoreAllMocks()
    document.body.replaceChildren()
  })

  it("acks beside the words, and selects no word there", () => {
    expect(list("<p>Hello</p>").twice("p")).toEqual({ acked: ["7:1"], selects: false })
  })

  it("on words selects one, unless it was a finger", () => {
    const { element, twice } = list("<p>Hello</p>", { words: true })
    expect(twice("p")).toEqual({ acked: [], selects: true })
    element.firstElementChild!.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerType: "touch" }))
    expect(twice("p").acked).toEqual(["7:1"])
  })

  it("does nothing on what has clicks of its own, with a modifier, or where the message cannot be acked", () => {
    for (const html of ["<a href='#'>x</a>", "<button>x</button>", "<code>x</code>", "<video></video>", "<span data-timeline-pin>x</span>"]) {
      expect(list(html).twice("[data-message-row] > *")).toEqual({ acked: [], selects: true })
    }
    expect(list("<p>Hello</p>").twice("p", { shiftKey: true }).acked).toEqual([])
    expect(list("<p>Hello</p>", { enabled: false }).twice("p")).toEqual({ acked: [], selects: true })
  })

  it("does nothing while messages are being selected", () => {
    const { controller, twice } = list("<p>Hello</p>")
    controller.setSelecting(true)
    expect(twice("p").acked).toEqual([])
  })
})
