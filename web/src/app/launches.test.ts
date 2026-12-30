import type { Destination } from "@inline/view"
import { describe, expect, it } from "vitest"
import { bindLaunches } from "./launches"
import { memoryStorage } from "./test-fixtures"

const ORIGIN = "https://alpha.inline.chat"

/** One window of the installed app, over its loads. */
const appWindow = () => {
  const storage = memoryStorage()
  const opened: Destination[] = []
  return {
    opened,
    load(path: string, options: { queued?: string[]; reloaded?: boolean } = {}) {
      let consumer: ((launch: { targetURL?: string | null }) => void) | undefined
      bindLaunches({
        queue: {
          setConsumer(next) {
            consumer = next
            for (const queued of options.queued ?? []) next({ targetURL: ORIGIN + queued })
          },
        },
        openedAt: ORIGIN + path,
        reloaded: options.reloaded ?? false,
        storage,
        open: (destination) => void opened.push(destination),
      })
      return (link: string | null) => consumer?.({ targetURL: link })
    },
  }
}

describe("a link opened in the installed app", () => {
  it("goes to its chat, and to New Thread and Search from the icon's menu", () => {
    const { load, opened } = appWindow()
    const launch = load("/")
    launch(`${ORIGIN}/c/12/m/3`)
    launch(`${ORIGIN}/new`)
    launch(`${ORIGIN}/search`)
    expect(opened).toEqual([{ kind: "message", chatId: "12", messageId: "3" }, { kind: "newThread" }, { kind: "search" }])
  })

  it("leaves the window where it is for the app's icon, a sign-in return and what it does not know", () => {
    const { load, opened } = appWindow()
    const launch = load("/c/5")
    for (const link of [`${ORIGIN}/`, `${ORIGIN}/?ticket=T&code_challenge=C`, `${ORIGIN}/nothing/here`, "https://elsewhere.test/c/1", "javascript:alert(1)", null]) launch(link)
    expect(opened).toEqual([])
  })

  it("does not open the page's own address again, but does a link that came while it loaded", () => {
    const { load, opened } = appWindow()
    const launch = load("/c/5", { queued: ["/c/5", "/c/6"] })
    expect(opened).toEqual([{ kind: "chat", chatId: "6" }])
    launch(`${ORIGIN}/c/5`)
    expect(opened.at(-1)).toEqual({ kind: "chat", chatId: "5" })
  })

  it("does not go back to the last link on a reload", () => {
    const { load, opened } = appWindow()
    load("/")(`${ORIGIN}/c/6`)
    // Went on to chat 9 since; the browser hands the last launch over again.
    const launch = load("/c/9", { queued: ["/c/6"], reloaded: true })
    expect(opened).toEqual([{ kind: "chat", chatId: "6" }])
    launch(`${ORIGIN}/c/6`)
    expect(opened).toHaveLength(2)
  })

  it("does nothing in a browser without it", () => {
    expect(() => bindLaunches({ queue: undefined, openedAt: ORIGIN, reloaded: false, storage: undefined, open: () => {} })).not.toThrow()
  })
})
