import { describe, expect, it } from "vitest"
import { queueShellWarmup, shellWarmers, shellWarmOrder, type ShellWarmers } from "./shell-warmup"
import { afterFirstPaint, bootWarmed } from "./view-chunks"

describe("the shell's warm-up after its first paint", () => {
  it("covers every after-paint name boot does not queue, in the table's order", () => {
    const expected = afterFirstPaint.filter((name) => name !== "content" && !(bootWarmed as readonly string[]).includes(name))
    expect(shellWarmOrder).toEqual(expected)
    // Every name has a warmer (the type says so too), and nothing else is warmed but `content` and the emoji table.
    const warmers = shellWarmers({ content: () => {}, layers: () => {}, mentions: () => {}, find: () => {}, quickSearch: () => {}, chatInfo: () => {}, settings: () => {} })
    expect(Object.keys(warmers).sort()).toEqual([...shellWarmOrder, "content", "emojiData"].sort())
  })

  it("loads content after the paint, then each name on the idle lane in order, the emoji table last, then marks the paint", async () => {
    const calls: string[] = []
    const tasks: (() => void | Promise<unknown>)[] = []
    let painted = false
    let afterPaint: (() => void) | undefined
    const warmers = Object.fromEntries(
      [...shellWarmOrder, "content", "emojiData"].map((name) => [name, () => void calls.push(name)]),
    ) as unknown as ShellWarmers
    queueShellWarmup({
      afterPaint: (fn) => {
        afterPaint = fn
      },
      warmup: {
        add: (task) => void tasks.push(task),
        painted: () => {
          painted = true
        },
      },
      warmers,
    })
    expect(painted).toBe(true)
    expect(calls).toEqual([])
    afterPaint?.()
    expect(calls).toEqual(["content"])
    for (const task of tasks) await task()
    expect(calls).toEqual(["content", ...shellWarmOrder, "emojiData"])
    expect(shellWarmOrder.indexOf("menus")).toBeLessThan(shellWarmOrder.indexOf("quickSearch"))
  })
})
