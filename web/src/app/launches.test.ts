import type { Destination } from "@inline/view"
import { describe, expect, it } from "vitest"
import { bindLaunches } from "./launches"
import { memoryStorage } from "./test-fixtures"

const ORIGIN = "https://alpha.inline.chat"

/** One window of the installed app, over its loads. */
const appWindow = () => {
  const storage = memoryStorage()
  const opened: Destination[] = []
  const loaded: string[] = []
  return {
    opened,
    loaded,
    kept: () => storage.getItem("inline.launch.last"),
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
        load: (address) => void loaded.push(address),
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

  it("leaves the window where it is for the app's icon and what it does not know", () => {
    const { load, opened } = appWindow()
    const launch = load("/c/5")
    for (const link of [`${ORIGIN}/`, `${ORIGIN}/nothing/here`, "https://elsewhere.test/c/1", "javascript:alert(1)", null]) launch(link)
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

  it("loads the page for a return from Google or Apple, and keeps no ticket", () => {
    const back = `${ORIGIN}/?ticket=T&code_challenge=C`
    const { load, opened, loaded, kept } = appWindow()
    load("/")(back)
    expect(loaded).toEqual([back])
    // That load is handed the same address: it is taken off the address bar there, once.
    load("/?ticket=T&code_challenge=C", { queued: ["/?ticket=T&code_challenge=C"] })
    load("/", { queued: ["/?ticket=T&code_challenge=C"], reloaded: true })
    expect([loaded.length, opened, kept()]).toEqual([1, [], null])
    load("/")(`https://elsewhere.test/?ticket=T&code_challenge=C`)
    expect(loaded).toHaveLength(1)
  })

  it("does nothing in a browser without it", () => {
    expect(() => bindLaunches({ queue: undefined, openedAt: ORIGIN, reloaded: false, storage: undefined, open: () => {}, load: () => {} })).not.toThrow()
  })
})
