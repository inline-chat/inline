import { describe, expect, test } from "bun:test"
import { urlEntities } from "./url"

const urls = (text: string) =>
  urlEntities(text).map(({ offset, length }) => text.slice(Number(offset), Number(offset + length)))

describe("urlEntities", () => {
  test("leaves the punctuation after an address out", () => {
    expect(urls("see https://a.com/b, www.c.com?! and (https://d.com/e_(f)).")).toEqual([
      "https://a.com/b",
      "www.c.com",
      "https://d.com/e_(f)",
    ])
    expect(urls("https://a.com/b.c,d?e=1;f")).toEqual(["https://a.com/b.c,d?e=1;f"])
  })

  test.each([".", ",", "!", "?", ";", ":"])("reads a long run of %j in one pass", (mark) => {
    const run = `https://a${mark.repeat(99_990)}`
    const startedAt = performance.now()
    expect(urls(`${run}b`)).toEqual([`${run}b`])
    expect(urls(run)).toEqual(["https://a"])
    expect(performance.now() - startedAt).toBeLessThan(100)
  })
})
