import type { ReactionSummary } from "@inline/core-protocol"
import type { UserID } from "@inline/ids"
import { describe, expect, it } from "vitest"
import { reactionChipLabel } from "../emoji/display"
import { compareCodePoints, orderReactions, reactionChipTooltip, reactionFaces, reactionLabel, reactorEntries } from "./reactions"

const reaction = (emoji: string, count: number, mine = false): ReactionSummary => ({ emoji, count, mine })

describe("orderReactions", () => {
  it("orders by count, highest first, then by emoji", () => {
    const ordered = orderReactions([reaction("😂", 1), reaction("👍", 3), reaction("❤️", 3), reaction("🎉", 2)])
    expect(ordered.map((r) => r.emoji)).toEqual(["❤️", "👍", "🎉", "😂"])
  })

  it("compares emoji by code point, not UTF-16 unit, as Swift does", () => {
    // U+FF01 sorts before U+1F600 by code point; by UTF-16 unit the surrogate 0xD83D would win.
    expect(compareCodePoints("！", "😀")).toBeLessThan(0)
    expect(["😀", "！"].sort()).toEqual(["😀", "！"])
    expect(orderReactions([reaction("😀", 1), reaction("！", 1)]).map((r) => r.emoji)).toEqual(["！", "😀"])
    expect(compareCodePoints("👍", "👍🏽")).toBeLessThan(0)
    expect(compareCodePoints("a", "a")).toBe(0)
  })

  it("drops empty reactions and keeps the input untouched", () => {
    const input = [reaction("👍", 0), reaction("🎉", 1)]
    expect(orderReactions(input).map((r) => r.emoji)).toEqual(["🎉"])
    expect(input.map((r) => r.emoji)).toEqual(["👍", "🎉"])
  })

  it("returns the same array for the same reactions, and a shared empty one for none", () => {
    const input = [reaction("👍", 2), reaction("🎉", 1)]
    expect(orderReactions(input)).toBe(orderReactions(input))
    expect(orderReactions(undefined)).toBe(orderReactions([]))
  })

  it("labels chips with the count and whether the viewer reacted", () => {
    expect(reactionLabel(reaction("👍", 3, true))).toBe("👍 3, including you")
    expect(reactionLabel(reaction("👍", 1))).toBe("👍 1")
  })

  it("names a chip by the emoji's name once the data is there, and says who reacted only when it knows", () => {
    expect(reactionChipLabel({ emoji: "👍", count: 3, mine: true }, undefined)).toBe("👍, 3, including you")
    const engine = { lookup: (emoji: string) => (emoji === "👍" ? { label: "thumbs up" } : undefined) } as unknown as Parameters<
      typeof reactionChipLabel
    >[1]
    expect(reactionChipLabel({ emoji: "👍", count: 3, mine: true }, engine)).toBe("thumbs up, 3, including you")
    const names: Record<string, string> = { "2": "Ada" }
    const nameOf = (userId: string) => names[userId]
    // Without who reacted, "You" only when the viewer is the one reactor.
    expect(reactionChipTooltip(reaction("👍", 1, true), nameOf, "1")).toBe("You")
    expect(reactionChipTooltip(reaction("👍", 2, true), nameOf, "1")).toBeUndefined()
    // A person who is not known yet is left out.
    const userIds = ["2", "1", "9"] as UserID[]
    expect(reactionChipTooltip({ ...reaction("👍", 3, true), userIds }, nameOf, "1")).toBe("Ada, You")
  })

  it("shows up to three faces, then the number", () => {
    const by = (...ids: string[]): ReactionSummary => ({ ...reaction("👍", ids.length), userIds: ids as UserID[] })
    expect(reactionFaces(by("1", "2", "3"))).toEqual(["1", "2", "3"])
    expect(reactionFaces(by("1", "2", "3", "4"))).toEqual([])
    expect(reactionFaces(reaction("👍", 1))).toEqual([])
  })
})

describe("reactorEntries", () => {
  const people = { "1": "Nora", "2": "Theo", "3": "Mia" } as Record<string, string>
  const options = (open: (userId: string) => void = () => {}) => ({
    viewerId: "1",
    nameOf: (userId: UserID) => people[userId],
    when: (seconds: number) => `at ${seconds}`,
    open,
  })

  it("lists who reacted and when, the newest first, one on its way before them", () => {
    const list = reactorEntries(
      { emoji: "👍", count: 4, mine: true, userIds: ["2", "3", "9", "1"] as UserID[], dates: { "2": 10, "3": 30, "9": 20 } as Record<UserID, number> },
      options(),
    )
    expect(list).toMatchObject([
      { label: "You" },
      { label: "Mia", detail: "at 30" },
      { label: "Unknown", detail: "at 20" },
      { label: "Theo", detail: "at 10" },
    ])
    expect(list[0]).not.toHaveProperty("detail")
  })

  it("goes to the person who is chosen, and is empty without a reaction or its people", () => {
    const opened: string[] = []
    const [first] = reactorEntries({ emoji: "👍", count: 1, mine: false, userIds: ["2" as UserID] }, options((userId) => opened.push(userId)))
    if (first?.type === "item") first.onSelect?.()
    expect(opened).toEqual(["2"])
    expect(reactorEntries(undefined, options())).toEqual([])
    expect(reactorEntries({ emoji: "👍", count: 1, mine: false }, options())).toEqual([])
  })
})
