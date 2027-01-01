// @vitest-environment happy-dom
import type { ReactionSummary } from "@inline/core-protocol"
import type { UserID } from "@inline/ids"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { paletteOf } from "../emoji/palette"
import { lookAtReactions, nextReactions, playArrival, playChange, type ReactionArrival, springTiming } from "./reaction-motion"

const by = (emoji: string, ...ids: string[]): ReactionSummary => ({
  emoji,
  count: ids.length,
  mine: ids.includes("1"),
  userIds: ids as UserID[],
})
const came = (arrivals: ReadonlyMap<string, ReactionArrival>) =>
  [...arrivals.values()].map(({ emoji, kind, userIds }) => `${emoji} ${kind} ${[...userIds].join(",")}`)

describe("which reactions just came", () => {
  it("none of those a row is first drawn with", () => {
    expect(came(nextReactions(undefined, [by("👍", "2")]).arrivals)).toEqual([])
  })

  it("a new emoji, and people joining one that was there", () => {
    const first = nextReactions(undefined, undefined)
    const second = nextReactions(first, [by("👍", "2")])
    expect(came(second.arrivals)).toEqual(["👍 new 2"])
    const third = nextReactions(second, [by("👍", "2", "1"), by("🎉", "3")])
    expect(came(third.arrivals)).toEqual(["👍 joined 1", "🎉 new 3"])
  })

  it("nothing when the core confirms what was shown, or someone leaves", () => {
    const shown = nextReactions(nextReactions(undefined, undefined), [by("👍", "2", "1")])
    const confirmed = nextReactions(shown, [by("👍", "2", "1")])
    expect(came(confirmed.arrivals)).toEqual([])
    expect(came(nextReactions(confirmed, [by("👍", "2")]).arrivals)).toEqual([])
  })

  it("goes by the number when who reacted is not known", () => {
    const shown = nextReactions(undefined, [{ emoji: "👍", count: 4, mine: false }])
    expect(came(nextReactions(shown, [{ emoji: "👍", count: 5, mine: false }]).arrivals)).toEqual(["👍 joined "])
    expect(came(nextReactions(shown, [{ emoji: "👍", count: 3, mine: false }]).arrivals)).toEqual([])
  })
})

describe("playing an arrival", () => {
  const animate = vi.fn((..._args: unknown[]) => ({}) as Animation)
  afterEach(() => {
    animate.mockClear()
    vi.unstubAllGlobals()
  })
  const chip = () => {
    const element = document.createElement("button")
    element.innerHTML = '<span data-reaction-emoji></span><span data-reaction-face="2"></span><span data-reaction-face="3"></span>'
    for (const part of [element, ...element.querySelectorAll("*")]) (part as HTMLElement).animate = animate as never
    return element
  }
  const arrival = (kind: "new" | "joined", ...ids: string[]): ReactionArrival => ({ kind, emoji: "👍", userIds: new Set(ids as UserID[]) })
  const context = { viewerId: "1", out: false, onAccent: false }

  it("moves the chip, its emoji and its faces for a new one, once", () => {
    const element = chip()
    const first = arrival("new", "2", "3")
    playArrival(element, first, context)
    expect(animate).toHaveBeenCalledTimes(4)
    playArrival(element, first, context)
    expect(animate).toHaveBeenCalledTimes(4)
  })

  it("moves the emoji and the new face for one that was there", () => {
    playArrival(chip(), arrival("joined", "3"), context)
    expect(animate).toHaveBeenCalledTimes(2)
  })

  it("leaves a number people join to its roll", () => {
    const element = chip()
    for (const face of element.querySelectorAll("[data-reaction-face]")) face.remove()
    const count = element.appendChild(document.createElement("span"))
    count.setAttribute("data-reaction-count", "")
    const pop = (count.animate = vi.fn() as never)
    playArrival(element, arrival("joined", "3"), context)
    expect(pop).not.toHaveBeenCalled()
  })

  it("only fades with reduced motion", () => {
    vi.stubGlobal("matchMedia", () => ({ matches: true }))
    playArrival(chip(), arrival("new", "2", "3"), context)
    expect(animate).toHaveBeenCalledOnce()
    expect(animate.mock.calls[0]![0]).toEqual({ opacity: [0, 1] })
  })

  it("settles without a bounce when fully damped", () => {
    const points = springTiming(0.2667, 1).easing.slice("linear(".length, -1).split(",").map(Number)
    expect(points.every((point, index) => index === 0 || point >= points[index - 1]!)).toBe(true)
    expect(Math.max(...points)).toBe(1)
  })

  it("springs past the end and settles there", () => {
    const { easing, duration } = springTiming(0.28, 0.62)
    const points = easing.slice("linear(".length, -1).split(",").map(Number)
    expect(points[0]).toBeCloseTo(0)
    expect(Math.max(...points)).toBeGreaterThan(1.05)
    expect(points.at(-1)).toBe(1)
    expect(duration).toBeGreaterThan(300)
    expect(duration).toBeLessThan(700)
  })
})

describe("changing the reactions on the page", () => {
  type Played = { element: HTMLElement; keyframes: Record<string, unknown>; animation: Animation }
  let played: Played[] = []
  const line = document.createElement("div")
  // Chips stand 6px apart; a face is 20px wide, 4px over the one before.
  type Chip = { emoji: string; faces?: string[]; count?: number; mine?: boolean }
  const widthOf = ({ faces, count }: Chip) => (faces ? 34 + 16 * faces.length : count! > 9 ? 45 : 38)
  const show = (...chips: Chip[]) => {
    const group = line.querySelector("[role=group]") ?? line.appendChild(document.createElement("div"))
    group.setAttribute("role", "group")
    let x = 0
    group.replaceChildren(
      ...chips.map((chip) => {
        const element = document.createElement("button")
        element.title = "You"
        element.dataset["box"] = `${x},${widthOf(chip)}`
        element.style.width = `${widthOf(chip)}px`
        Object.defineProperty(element, "offsetHeight", { value: 26 })
        element.style.backgroundColor = chip.mine ? "blue" : "white"
        element.innerHTML = `<span data-reaction-emoji>${chip.emoji}</span>${
          chip.faces?.map((id, index) => `<span data-reaction-face="${id}" data-box="${x + 26 + 16 * index},20"></span>`).join("") ??
          `<span data-reaction-count data-box="${x + 24},8">${chip.count}</span>`
        }`
        x += widthOf(chip) + 6
        return element
      }),
    )
    line.dataset["box"] = `0,${x - 6}`
  }
  const change = (before: Chip[], after: Chip[], arrivals: [string, string[]][] = []) => {
    show(...before)
    const look = lookAtReactions(line)!
    show(...after)
    playChange(line, look, new Map(arrivals.map(([emoji, ids]) => [emoji, { kind: "joined", emoji, userIds: new Set(ids as UserID[]) }])))
  }
  const chip = (emoji: string) => [...line.querySelectorAll<HTMLElement>("[role=group] button")].find((it) => it.textContent.includes(emoji))!
  const on = (element: Element | null, property: string) => played.find((it) => it.element === element && property in it.keyframes)?.keyframes[property]
  const finish = () => played.forEach(({ animation }) => animation.onfinish?.({} as AnimationPlaybackEvent))

  beforeEach(() => {
    played = []
    document.body.append(line)
    line.getAnimations = () => []
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
      const [x = 0, width = 0] = this.getAttribute("data-box")?.split(",").map(Number) ?? []
      const top = this.hasAttribute("data-reaction-face") ? 3 : 0
      return { left: x, right: x + width, width, top, bottom: 26 - top, height: 26 - 2 * top } as DOMRect
    })
    vi.spyOn(Element.prototype, "animate").mockImplementation(function (this: Element, keyframes: unknown) {
      const animation = { cancel: () => {} } as Animation
      played.push({ element: this as HTMLElement, keyframes: keyframes as Record<string, unknown>, animation })
      return animation
    })
  })
  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    line.remove()
    line.replaceChildren()
  })

  it("widens the chip, and fills it, when the viewer joins", () => {
    change([{ emoji: "👍", faces: ["2"] }], [{ emoji: "👍", faces: ["2", "1"], mine: true }], [["👍", ["1"]]])
    expect(on(chip("👍"), "width")).toEqual(["50px", "66px"])
    expect(on(chip("👍"), "backgroundColor")).toEqual(["white", "blue"])
    // The new face pops with its arrival, and the one that was there stays.
    expect(on(chip("👍").querySelector('[data-reaction-face="1"]'), "scale")).toBeUndefined()
    expect(on(chip("👍").querySelector('[data-reaction-face="2"]'), "translate")).toBeUndefined()
  })

  it("sparks where the emoji comes to rest, not where its chip still is", () => {
    const row = document.createElement("div")
    row.setAttribute("data-message-row", "")
    row.innerHTML = '<span data-reaction-sparks data-box="0,0"></span>'
    document.body.append(row)
    row.append(line)
    show({ emoji: "🎉", faces: ["3"] }, { emoji: "👍", faces: ["2"] })
    const look = lookAtReactions(line)!
    show({ emoji: "👍", faces: ["2", "1"], mine: true }, { emoji: "🎉", faces: ["3"] })
    const arrival = { kind: "joined", emoji: "👍", userIds: new Set(["1"] as UserID[]) } as const
    const mark = chip("👍").querySelector<HTMLElement>("[data-reaction-emoji]")!
    mark.dataset["box"] = "4,18"
    playChange(line, look, new Map([["👍", arrival]]))
    // It starts where it was, in second place, and the bubble has yet to close.
    mark.dataset["box"] = "60,18"
    row.querySelector<HTMLElement>("[data-reaction-sparks]")!.dataset["box"] = "-40,0"
    playArrival(chip("👍"), arrival, { viewerId: "1", out: false, onAccent: false })
    const specks = [...row.querySelectorAll<HTMLElement>("[data-reaction-sparks] > span")]
    expect(specks.length).toBe(9)
    for (const speck of specks) expect(Number.parseFloat(speck.style.left) + Number.parseFloat(speck.style.width) / 2).toBeCloseTo(13)
    row.remove()
  })

  it("closes over a face that leaves, which stays inside until it is gone", () => {
    change([{ emoji: "👍", faces: ["2", "3"] }], [{ emoji: "👍", faces: ["2"] }])
    expect(on(chip("👍"), "width")).toEqual(["66px", "50px"])
    const leaving = chip("👍").querySelector<HTMLElement>("[inert]")!
    expect(on(leaving, "scale")).toEqual([1, 0.01])
    expect(leaving.matches("[data-reaction-face]")).toBe(false)
    finish()
    expect(chip("👍").querySelector("[inert]")).toBeNull()
  })

  it("moves the faces that stay to their new places", () => {
    change([{ emoji: "👍", faces: ["2", "3"] }], [{ emoji: "👍", faces: ["3"] }])
    expect(on(chip("👍").querySelector('[data-reaction-face="3"]'), "translate")).toEqual(["16px 0px", "0px 0px"])
  })

  it("rolls the number up as it grows and down as it shrinks", () => {
    for (const [before, after, from, to] of [
      [9, 10, "0px 10px", "0px -10px"],
      [10, 9, "0px -10px", "0px 10px"],
    ] as const) {
      played = []
      change([{ emoji: "👍", count: before }], [{ emoji: "👍", count: after }])
      const old = chip("👍").querySelector("[inert]")
      expect(old?.textContent).toBe(String(before))
      expect(on(chip("👍").querySelector("[data-reaction-count]"), "translate")).toEqual([from, "0px 0px"])
      expect(on(old, "translate")).toEqual(["0px 0px", to])
    }
  })

  it("never empties the chip between faces and a number", () => {
    change([{ emoji: "👍", faces: ["2", "3", "4"] }], [{ emoji: "👍", count: 4 }], [["👍", ["1"]]])
    expect(chip("👍").querySelectorAll("[inert]")).toHaveLength(3)
    expect(on(chip("👍").querySelector("[data-reaction-count]"), "opacity")).toEqual([0, 1])

    played = []
    change([{ emoji: "👍", count: 4 }], [{ emoji: "👍", faces: ["2", "3", "4"] }])
    expect(chip("👍").querySelector("[inert]")?.textContent).toBe("4")
    const last = chip("👍").querySelector('[data-reaction-face="4"]')
    expect(on(last, "scale")).toEqual([0.01, 1])
    // It starts inside the chip as wide as it was.
    expect(on(last, "translate")).toEqual(["-43px 0px", "0px 0px"])
  })

  it("shrinks a chip nobody gives any more, out of reach, and moves the next one over", () => {
    change([{ emoji: "👍", faces: ["2"] }, { emoji: "🎉", faces: ["3"] }], [{ emoji: "🎉", faces: ["3"] }])
    const leaving = line.querySelector<HTMLElement>(":scope > [inert]")!
    expect(leaving.textContent).toBe("👍")
    expect(leaving.title).toBe("")
    expect(on(leaving, "scale")).toEqual([1, 0.01])
    expect(on(chip("🎉"), "translate")).toEqual(["56px 0px", "0px 0px"])
    finish()
    expect(line.querySelector("[inert]")).toBeNull()
  })

  it("only fades a chip out with reduced motion", () => {
    vi.stubGlobal("matchMedia", () => ({ matches: true }))
    change([{ emoji: "👍", faces: ["2"] }, { emoji: "🎉", faces: ["3"] }], [{ emoji: "🎉", faces: ["3", "4"] }])
    expect(played.map(({ keyframes }) => Object.keys(keyframes))).toEqual([["opacity"]])
  })

  it("does nothing when nothing changed", () => {
    change([{ emoji: "👍", faces: ["2"] }, { emoji: "🎉", count: 5 }], [{ emoji: "👍", faces: ["2"] }, { emoji: "🎉", count: 5 }])
    expect(played).toEqual([])
  })
})

describe("an emoji's colors", () => {
  const pixels = (...colors: [number, number, number, number][]) => colors.flat()
  it("are its strongest ones, a tint beside a single one, and grays without any", () => {
    const [red, tint] = paletteOf(pixels([220, 30, 40, 255], [220, 30, 40, 255], [0, 0, 0, 0]))
    expect(red![0]).toBeGreaterThan(200)
    expect(red![1]).toBeLessThan(80)
    expect(tint![1]).toBeGreaterThan(red![1])
    const two = paletteOf(pixels([250, 200, 30, 255], [250, 200, 30, 255], [30, 120, 240, 255]))
    expect(two).toHaveLength(2)
    expect(paletteOf(pixels([90, 90, 90, 255], [0, 0, 0, 255]))).toEqual(paletteOf([]))
  })
})
