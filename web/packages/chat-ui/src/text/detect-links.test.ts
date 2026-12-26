import { describe, expect, it } from "vitest"
import type { InlineNode, ParagraphNode } from "./types"
import { buildTextDocument } from "./build"
import { detectLinks } from "./detect-links"

const found = (text: string) => detectLinks(text).map(({ start, end }) => text.slice(start, end))

/** The links a message with no entities renders, as `text -> href`. */
const rendered = (text: string, entities: unknown = undefined): string[] =>
  buildTextDocument(text, entities).blocks.flatMap((block) =>
    block.kind === "paragraph"
      ? (block as ParagraphNode).children
          .filter((node): node is Extract<InlineNode, { kind: "link" }> => node.kind === "link")
          .map((node) => `${text.slice(node.start, node.end)} -> ${node.link.href}`)
      : [],
  )

// The cases of the Mac's `LinkDetectorTests.swift`.
describe("links without an entity", () => {
  it.each([
    ["The service is hosted at bot.x.shop and is always online.", "bot.x.shop"],
    ["Open: https://example.shop/path/to/resource?foo=bar&baz=qux", "https://example.shop/path/to/resource?foo=bar&baz=qux"],
    ["Open: https://example.shop/path/to.", "https://example.shop/path/to"],
    ["google.com", "google.com"],
    ["see google.com/path?query=1 now", "google.com/path?query=1"],
    ["(https://example.com/a)", "https://example.com/a"],
    ["at http://localhost:8080/a", "http://localhost:8080/a"],
    ["https://en.wikipedia.org/wiki/Swift_(programming_language)", "https://en.wikipedia.org/wiki/Swift_(programming_language)"],
    ["https://github.com/a/README.md", "https://github.com/a/README.md"],
    ["See https://docs.rs/tokio", "https://docs.rs/tokio"],
    ["See notion.so/page", "notion.so/page"],
    ["سلام.example.com", "سلام.example.com"],
    ["EXAMPLE.COM", "EXAMPLE.COM"],
  ])("finds one in %j", (text, link) => {
    expect(found(text)).toEqual([link])
  })

  it.each([
    "Please reach us at mo@inline.chat for support.",
    "000.123",
    "take a look.rightnow not tomorrow",
    "test.srt",
    "192.168.1.1",
    "v1.2.3",
    "archive.tar.gz",
    "README.md",
    "README.MD and notes.md/path?x=1",
    "Reading lib.rs, main.py, run.sh and user.id now",
    "Text arrives in small pieces. ".repeat(200),
  ])("finds none in %j", (text) => {
    expect(found(text)).toEqual([])
  })

  it("scans long tokens that never become a link quickly", () => {
    const started = performance.now()
    expect(found("a".repeat(200_000))).toEqual([])
    expect(found("a.".repeat(100_000) + "!")).toEqual([])
    expect(found("a-".repeat(100_000) + "://")).toEqual([])
    expect(performance.now() - started).toBeLessThan(4_000)
  })

  // The time grows with the length of the text, not with its square: that takes a minute here,
  // so the limits below can leave a busy machine all the room it needs.
  it.each([
    ["closing brackets", "https://a" + ")".repeat(100_000), "https://a"],
    ["dots", "https://a" + ".".repeat(100_000) + "b", "https://a" + ".".repeat(100_000) + "b"],
    ["commas after a path", "a.com/" + ",".repeat(100_000) + "b", "a.com/" + ",".repeat(100_000) + "b"],
  ])("ends a link quickly after a long run of %s", (_what, text, link) => {
    const started = performance.now()
    expect(found(text)).toEqual([link])
    expect(performance.now() - started).toBeLessThan(4_000)
  })

  it("keeps a bracket the link opened, however many close", () => {
    expect(found("(see https://a.co/x_(y)))")).toEqual(["https://a.co/x_(y)"])
    expect(found("https://a.co/((b)")).toEqual(["https://a.co/((b)"])
    // Only the punctuation at the very end is the sentence's, as on the Mac.
    expect(found("(see https://x.com/docs.)")).toEqual(["https://x.com/docs."])
  })

  it("leaves a bare domain inside a link with a scheme alone, in a message full of both", () => {
    const text = "https://a.co/b.io c.io ".repeat(60_000)
    const started = performance.now()
    expect(found(text)).toEqual(Array.from({ length: 60_000 }, () => ["https://a.co/b.io", "c.io"]).flat())
    expect(performance.now() - started).toBeLessThan(4_000)
  })
})

describe("in a message", () => {
  it("links a bot's plain text", () => {
    expect(rendered("PR ready: https://github.com/inline-chat/inline/pull/296, docs at inline.chat/docs.")).toEqual([
      "https://github.com/inline-chat/inline/pull/296 -> https://github.com/inline-chat/inline/pull/296",
      "inline.chat/docs -> https://inline.chat/docs",
    ])
  })

  it("leaves code, and what an entity already covers, alone", () => {
    const text = "run curl x.ai or open docs.com"
    expect(rendered(text, [{ type: "code", offset: 4, length: 9 }])).toEqual(["docs.com -> https://docs.com/"])
    // The label of a link keeps the link's own target, and one link.
    expect(rendered(text, [{ type: "textUrl", offset: 22, length: 8, url: "https://real.example/" }])).toEqual([
      "x.ai -> https://x.ai/",
      "docs.com -> https://real.example/",
    ])
    // A refused target does not turn into a link to its label.
    expect(rendered("docs.com", [{ type: "textUrl", offset: 0, length: 8, url: "javascript:alert(1)" }])).toEqual([])
  })

  it("keeps styles inside a link", () => {
    expect(rendered("see https://example.com/a", [{ type: "bold", offset: 0, length: 25 }])).toHaveLength(1)
  })

  it("never links what the allowlist refuses", () => {
    expect(rendered("ftp://a.com/x file:///etc/passwd javascript://x https://u:p@bank.com omnifocus://task/1")).toEqual([])
  })
})
