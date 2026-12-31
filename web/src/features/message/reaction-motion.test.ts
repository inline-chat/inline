// @vitest-environment happy-dom
import type { ReactionSummary } from "@inline/core-protocol"
import type { UserID } from "@inline/ids"
import { afterEach, describe, expect, it, vi } from "vitest"
import { paletteOf } from "../emoji/palette"
import { nextReactions, playArrival, playRemoval, type ReactionArrival, springTiming } from "./reaction-motion"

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

  it("only fades with reduced motion", () => {
    vi.stubGlobal("matchMedia", () => ({ matches: true }))
    playArrival(chip(), arrival("new", "2", "3"), context)
    expect(animate).toHaveBeenCalledOnce()
    expect(animate.mock.calls[0]![0]).toEqual({ opacity: [0, 1] })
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

describe("taking a reaction back", () => {
  it("fades a copy that no one can press, and takes it away after", () => {
    const row = document.body.appendChild(document.createElement("div"))
    row.setAttribute("data-message-row", "7:1")
    const chip = row.appendChild(document.createElement("button"))
    chip.title = "You"
    const fade = {} as Animation
    vi.spyOn(Element.prototype, "animate").mockReturnValue(fade)
    playRemoval(chip)
    chip.remove()
    const copy = row.firstElementChild as HTMLElement
    expect(copy.inert).toBe(true)
    expect(copy.title).toBe("")
    fade.onfinish?.({} as AnimationPlaybackEvent)
    expect(row.childElementCount).toBe(0)
    row.remove()
    vi.restoreAllMocks()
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
