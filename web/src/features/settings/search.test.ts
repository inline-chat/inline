import { describe, expect, it } from "vitest"
import { SETTINGS_ITEMS, SETTINGS_PAGES } from "./catalog"
import { buildSearchIndex, foldText, pagesWithResults, searchSettings, searchWords } from "./search"

const index = buildSearchIndex(SETTINGS_PAGES, SETTINGS_ITEMS)
const ids = (query: string, entries = index) => searchSettings(query, entries).map((entry) => entry.id)

describe("catalog", () => {
  it("has unique item IDs, each on a listed page", () => {
    const seen = new Set<string>()
    for (const spec of SETTINGS_ITEMS) {
      expect(seen.has(spec.id)).toBe(false)
      seen.add(spec.id)
      expect(SETTINGS_PAGES.some((page) => page.id === spec.page)).toBe(true)
    }
  })

  it("lists the pages in Mac order, each with something to find", () => {
    expect(SETTINGS_PAGES.map((page) => page.id)).toEqual([
      "account",
      "general",
      "appearance",
      "notifications",
      "privacy",
      "data",
      "sessions",
      "bots",
      "hotkeys",
      "updates",
    ])
    for (const page of SETTINGS_PAGES) expect(SETTINGS_ITEMS.some((item) => item.page === page.id), page.id).toBe(true)
  })
})

describe("search", () => {
  it("folds case, diacritics and width", () => {
    expect(foldText("Thème ＡＢＣ")).toBe("theme abc")
    expect(searchWords("Check-Spelling, while typing!")).toEqual(["check", "spelling", "while", "typing"])
  })

  it("matches nothing for an empty or punctuation-only query", () => {
    expect(ids("")).toEqual([])
    expect(ids("  -- ")).toEqual([])
  })

  it("ranks a title prefix over a title word over a keyword over context", () => {
    expect(ids("theme")).toEqual(["theme"])
    // "spacing": title word of Line Spacing, keyword of nothing else.
    expect(ids("spacing")).toEqual(["lineSpacing"])
    // "dark": keyword of Appearance only.
    expect(ids("dark")).toEqual(["appearance"])
    // "appearance": title prefix of the Appearance row first, then the rest of the page by context.
    const appearance = ids("appearance")
    expect(appearance[0]).toBe("appearance")
    expect(appearance).toContain("unreadBadgeStyle")
  })

  it("requires every word to match, in any field", () => {
    expect(ids("send enter")).toEqual(["sendMessages"])
    expect(ids("send zebra")).toEqual([])
    expect(ids("unread badge")).toEqual(["unreadBadgeStyle", "appBadge"])
  })

  it("prefix-matches words and ignores case and accents", () => {
    expect(ids("SPELL")).toEqual(["checkSpelling"])
    expect(ids("thème")).toEqual(["theme"])
    expect(ids("log")).toContain("signOut")
  })

  it("keeps index order for ties", () => {
    // The last three are matched only through the page's title and the section's.
    expect(ids("storage")).toEqual(["storageUsage", "downloadedMedia", "maximumSize", "keptOnDevice"])
  })

  it("finds the account's own controls by their titles and by the Mac's words", () => {
    expect(ids("bots")).toEqual(["bots"])
    expect(ids("token")).toEqual(["bots"])
    expect(ids("devices")[0]).toBe("otherDevices")
    expect(ids("sign out")).toEqual(["signOut", "otherDevices"])
    expect(ids("clear cache")).toEqual(["downloadedMedia"])
    expect(ids("timezone")).toEqual(["shareTimeZone"])
    expect(ids("privacy")).toEqual(expect.arrayContaining(["appearInGlobalSearch", "transcribeVoiceMessages"]))
    expect(ids("discoverable")).toEqual(["appearInGlobalSearch"])
    expect(ids("transcript")).toEqual(["transcribeVoiceMessages"])
    expect(ids("mentions")).toEqual(["notificationMode"])
    for (const words of ["turn on notifications", "turn off notifications", "disable notifications", "notifications blocked"]) expect(ids(words)).toEqual(["showNotifications"])
  })

  it("finds the message style by what it looks like", () => {
    for (const words of ["message style", "bubbles", "minimal", "compact messages"]) expect(ids(words)[0], words).toBe("messageStyle")
    expect(ids("layout")).toEqual(expect.arrayContaining(["messageStyle", "centeredChats"]))
  })

  it("names the pages that have results, in list order", () => {
    const results = searchSettings("badge", index)
    expect(pagesWithResults(results, SETTINGS_PAGES)).toEqual(["appearance", "notifications"])
  })
})
