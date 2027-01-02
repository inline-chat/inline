import { describe, expect, it } from "vitest"
import { linkedUserIds } from "./mention-links"

describe("linkedUserIds", () => {
  it.each<[string, bigint[]]>([
    ["[@Sam](inline://user?id=7) can you check?", [7n]],
    ["[Sam](inline://user/7), [Kim](in://user?user_id=8) and [Sam](inline://user?id=7)", [7n, 8n]],
    ["[@Claude](inline://user?id=9&agent_id=3)", [9n]],
    ["[@Sam](<inline://user?id=7>)", [7n]],
    ["- a list\n  - [@Sam](inline://user?id=7)\n\n> [@Kim](inline://user?id=8)", [7n, 8n]],
    ["**Owner:** [**Sam**](inline://user?id=7)\n\n--------------------\n\n*[@Kim](inline://user?id=8)*", [7n, 8n]],
    ["it`s fine\n\n[@Sam](inline://user?id=7) don`t", [7n]],
    ["```\ncode\n```\n[@Sam](inline://user?id=7)", [7n]],
    ["- a\n    - [@Sam](inline://user?id=7)\n\t- [@Kim](inline://user?id=8)", [7n, 8n]],
    ["1. a\n\n    [@Sam](inline://user?id=7) reviews", [7n]],
    ["Ping [@Sam][1] and [@Kim].\n\n[1]: inline://user?id=7\n[1]: inline://user?id=9\n[@Kim]: inline://user?id=8", [7n, 8n]],
    // Not people, or not a mention.
    ["@sam, medium.com/@sam and [post](https://medium.com/@sam)", []],
    ["[Launch](inline://chat?id=7) and [x](inline://users?id=7)", []],
    ["inline://user?id=7", []],
    ["`[@Sam](inline://user?id=7)` and ``a ` [@Sam](inline://user?id=7)``", []],
    ["```md\n[@Sam](inline://user?id=7)\n```", []],
    ["~~~\n[@Sam](inline://user?id=7)", []],
    ["    [@Sam](inline://user?id=7)", []],
    ["\\[@Sam](inline://user?id=7) and [@Sam\\](inline://user?id=7)", []],
    ["- ```\n  [@Sam](inline://user?id=7)\n  ```", []],
    ["[@Sam](inline://user?id=0) [@Sam](inline://user?id=x) [@Sam](inline://user?id=99999999999999999999)", []],
  ])("%s", (text, ids) => {
    expect(linkedUserIds(text)).toEqual(ids)
  })

  it("stays quick on the longest message, whatever is in it", () => {
    for (const piece of ["`", "[", "]", "](inline://user?id=", "`a``b```c", "~~~\n", "- ", "1. ", "> ", "*a_", "]    ", "* a\n"]) {
      const started = process.cpuUsage()
      linkedUserIds(`${piece.repeat(Math.ceil(8000 / piece.length))} [@Sam](inline://user?id=7)`)
      expect(process.cpuUsage(started).user / 1000, piece).toBeLessThan(1500)
    }
  })
})
