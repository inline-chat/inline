import { describe, expect, it } from "bun:test"
import { parseNotionUrl } from "./auth/providers/notion/parse"
import { extractPreviewRoutes, isBlockedHostname, normalizePreviewUrl, trimUrlToken } from "./index"

const address = "https://example.com/a"

describe("trimUrlToken", () => {
  it.each([
    [address, address],
    [`  ${address}\n`, address],
    // Balanced brackets belong to the address.
    [`${address}_(b)`, `${address}_(b)`],
    [`${address}_(b)_(c)`, `${address}_(b)_(c)`],
    [`${address}((b))`, `${address}((b))`],
    // An opening bracket without its pair stays.
    [`${address}(b`, `${address}(b`],
    // Closing brackets without a pair go, one for each.
    [`${address})`, address],
    [`${address})))`, address],
    [`${address}_(b))`, `${address}_(b)`],
    [`(${address})`, address],
    [`((${address}_(b)))`, `${address}_(b)`],
    [`https://example.com/a)b)`, `https://example.com/a)b`],
    [`https://example.com/a)b`, `https://example.com/a)b`],
    // Closing punctuation goes, also behind a quote.
    [`${address}.`, address],
    [`${address}?!...`, address],
    [`${address},;:`, address],
    [`${address}."`, address],
    [`${address}).`, address],
    // Only once: what a bracket was hiding stays.
    [`${address}.)`, `${address}.`],
    [`${address}".`, `${address}"`],
    [`${address}")`, `${address}"`],
    // Punctuation inside the address stays.
    ["https://example.com/a.b,c;d:e!f?g=1", "https://example.com/a.b,c;d:e!f?g=1"],
    // Quotes and angle brackets around it go.
    [`<${address}>`, address],
    [`"'\`${address}\`'"`, address],
    [`>${address}<`, `>${address}<`],
    ["", ""],
    ["  ", ""],
    [")))", ""],
    ["(((", ""],
    ["...", ""],
    ["<>", ""],
    [")(", ")("],
    [`${address}/😀)`, `${address}/😀`],
  ])("%j becomes %j", (input, expected) => {
    expect(trimUrlToken(input)).toBe(expected)
  })
})

describe("tracking parameters", () => {
  it.each([
    [`${address}?utm_source=x&utm_medium=y`, address],
    [`${address}?utm_source=x&b=1&REF=2&b=3&fbclid`, `${address}?b=1&b=3`],
    [`${address}?utm_source=x&b=a+b%2Fc&c=%C3%A9`, `${address}?b=a+b%2Fc&c=%C3%A9`],
    // An address that has none keeps its query as written.
    [`${address}?b=a%20b&c`, `${address}?b=a%20b&c`],
  ])("%j becomes %j", (input, expected) => {
    expect(normalizePreviewUrl(input)).toBe(expected)
  })

  it("also leaves notion's own out of its addresses", () => {
    const page = "https://www.notion.so/Page-0123456789abcdef0123456789abcdef"
    expect(parseNotionUrl(`${page}?source=x&v=1&pvs=4&utm_source=y`)?.normalizedUrl).toBe(`${page}?v=1`)
  })
})

describe("long text", () => {
  const length = 100_000
  const fill = (start: string, unit: string, end = "") =>
    start + unit.repeat(Math.floor((length - start.length - end.length) / unit.length)) + end

  const elapsed = (run: () => unknown): number => {
    const startedAt = performance.now()
    run()
    return performance.now() - startedAt
  }

  const marks = [")", "(", ".", ",", "!", "?", ";", ":", ">", "<", '"', "'", "`", " "]

  it.each(marks)("trims a run of %j in one pass", (mark) => {
    for (const text of [fill(address, mark), fill(address, mark, "b"), fill("", mark, address), fill("", mark)]) {
      expect(elapsed(() => trimUrlToken(text))).toBeLessThan(100)
    }
    expect(trimUrlToken(fill(address, mark, "b"))).toBe(fill(address, mark, "b"))
  })

  it("removes every unmatched bracket of a long run", () => {
    expect(trimUrlToken(fill(address, ")"))).toBe(address)
    expect(trimUrlToken(`${address}${"(".repeat(40_000)}${")".repeat(50_000)}`)).toBe(
      `${address}${"(".repeat(40_000)}${")".repeat(40_000)}`,
    )
  })

  it.each([
    ...marks.flatMap((mark) => [fill("https://a", mark), fill("https://a", mark, "b"), fill(`${address}?b=`, mark, "b")]),
    fill(`${address}?`, "ref&b&"),
    `${address}?${Array.from({ length: 9_000 }, (_, index) => `utm_${index}`).join("&")}`,
    fill("https://www.notion.so/0123456789abcdef0123456789abcdef?", "source&b&"),
    fill("", "https://a) "),
    fill("", "www."),
  ].map((text) => [`${text.slice(0, 64)}…${text.slice(-3)}`, text] as const))("finds the links in %s", (_, text) => {
    expect(elapsed(() => extractPreviewRoutes(text, [], { limit: 5 }))).toBeLessThan(100)
  })

  it("reads a host name with many dots", () => {
    expect(isBlockedHostname(fill("localhost", "."))).toBe(true)
    expect(elapsed(() => isBlockedHostname(fill("a", ".", "b")))).toBeLessThan(100)
  })
})
