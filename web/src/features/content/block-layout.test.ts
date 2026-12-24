import { buildBlockTree, type RichBlock } from "@inline/chat-ui"
import type { ContentBlock, TextRange } from "@inline/core-protocol"
import { describe, expect, it } from "vitest"
import { blocksDirection, claimsWidth, gapAbove, languageName, lineCount } from "./block-layout"

/** The blocks `build` makes, through the real model. */
const blocks = (build: (text: (value: string) => TextRange) => ContentBlock[]): readonly RichBlock[] => {
  let text = ""
  const made = build((value) => {
    const range = { offset: text.length, length: value.length }
    text += `${value}\n`
    return range
  })
  return buildBlockTree({ text, blocks: made, date: 1 })?.blocks ?? []
}

const gaps = (list: readonly RichBlock[], place: Parameters<typeof gapAbove>[2] = "root") =>
  list.map((block, index) => gapAbove(block, list[index - 1], place))

describe("the room above a block", () => {
  it("is a paragraph's between paragraphs and a block's between other things", () => {
    const list = blocks((t) => [
      { kind: "paragraph", text: t("One") },
      { kind: "paragraph", text: t("Two") },
      { kind: "code", text: t("three") },
      { kind: "paragraph", text: t("Four") },
    ])
    expect(gaps(list)).toEqual(["none", "paragraph", "block", "block"])
  })

  it("is wide above a heading and narrow below it", () => {
    const list = blocks((t) => [
      { kind: "paragraph", text: t("Before") },
      { kind: "heading", level: 2, text: t("Heading") },
      { kind: "paragraph", text: t("After") },
      { kind: "heading", level: 2, text: t("Another") },
      { kind: "heading", level: 3, text: t("One under it") },
    ])
    expect(gaps(list)).toEqual(["none", "headingAbove", "headingBelow", "headingAbove", "headingAbove"])
  })

  it("holds a heading, a quote and code off the bubble's edge, but not inside another block", () => {
    const first = (build: Parameters<typeof blocks>[0], place: "root" | "nested") => gaps(blocks(build), place)[0]
    const heading: Parameters<typeof blocks>[0] = (t) => [{ kind: "heading", level: 1, text: t("Title") }]
    const quote: Parameters<typeof blocks>[0] = (t) => [{ kind: "quote", children: [{ kind: "paragraph", text: t("Said") }] }]
    expect([first(heading, "root"), first(quote, "root"), first(heading, "nested"), first(quote, "nested")]).toEqual([
      "edge",
      "edge",
      "none",
      "none",
    ])
  })

  it("keeps a list inside a list item as close as its items are", () => {
    const [list] = blocks((t) => [
      {
        kind: "list",
        style: "unordered",
        items: [
          {
            children: [
              { kind: "paragraph", text: t("Outer") },
              { kind: "list", style: "unordered", items: [{ children: [{ kind: "paragraph", text: t("Inner") }] }] },
            ],
          },
        ],
      },
    ])
    const item = list?.kind === "list" ? (list.items[0]?.children ?? []) : []
    expect(gaps(item, "listItem")).toEqual(["none", "listItem"])
    expect(gaps(item, "nested")).toEqual(["none", "block"])
  })
})

describe("which way blocks read", () => {
  it("is the way of the first letters in them", () => {
    const [list] = blocks((t) => [
      {
        kind: "list",
        style: "unordered",
        items: [{ children: [{ kind: "paragraph", text: t("12") }, { kind: "paragraph", text: t("سلام") }] }],
      },
    ])
    expect(blocksDirection(list ? [list] : [])).toBe("rtl")
    expect(blocksDirection(blocks((t) => [{ kind: "paragraph", text: t("Hello سلام") }]))).toBe("ltr")
    expect(blocksDirection(blocks((t) => [{ kind: "paragraph", text: t("12, 34") }]))).toBeUndefined()
  })

  it("is the sender's own choice when there is one", () => {
    const list = blocks((t) => [{ kind: "quote", rtl: true, children: [{ kind: "paragraph", text: t("Hello") }] }])
    expect(blocksDirection(list)).toBe("rtl")
  })
})

describe("the whole width", () => {
  it("is for cards, code and tables, not for text", () => {
    const list = blocks((t) => [
      { kind: "code", text: t("x") },
      { kind: "paragraph", text: t("Short") },
      { kind: "quote", children: [{ kind: "paragraph", text: t("Short") }] },
      { kind: "callout", tone: "info", children: [{ kind: "paragraph", text: t("Short") }] },
    ])
    expect(list.map(claimsWidth)).toEqual([true, false, false, true])
  })
})

describe("code", () => {
  it("names its language as people write it", () => {
    expect(["ts", "SH", "py", "yml", "elixir", "C++"].map(languageName)).toEqual(["TypeScript", "Shell", "Python", "YAML", "Elixir", "C++"])
  })

  it("has as many numbers as lines", () => {
    expect(["", "one", "one\n", "one\ntwo", "one\n\ntwo\n"].map(lineCount)).toEqual([1, 1, 1, 2, 3])
  })
})
