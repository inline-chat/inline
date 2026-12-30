/**
 * Load every page headless in the installed Google Chrome and fail on any
 * page error, console error or console warning, including Solid's
 * development diagnostics (a value read once that will never update, an
 * uncaught error that halts updates). Four at a time. Run it against the
 * development server:
 * Solid reports those only in development builds.
 *
 *   bun tooling/smoke-pages.ts --base http://localhost:8011
 *   bun tooling/smoke-pages.ts --base ... lab-ui.html "?demo=small"
 *
 * The demo account also opens two chats, Settings, its Data & Storage page, a
 * search for people in New Thread and an agent's settings: a pane's views are created on the first
 * open, so their warnings show only then.
 *
 * Every page also gets the dynamic-style check: each StyleX variable an
 * element sets inline (`--x-...`) must be one some stylesheet reads. StyleX's
 * runtime once wrote them in kebab case while the CSS read camel case, and
 * every dynamic style (avatar colors, sizes) silently did nothing.
 *
 * And every bubble's tail must paint under the bubble's content: it overlaps
 * the text's first pixels, and over it, it cut the first letter of short
 * messages.
 */

import { readdirSync } from "node:fs"
import { chromium } from "playwright-core"

/** Known messages, by page, each with the reason it is accepted. Keep this short. */
const accepted: { page: RegExp; message: RegExp; reason: string }[] = [
  {
    page: /lab-content\.html/,
    message: /Failed to load resource: net::ERR_FILE_NOT_FOUND/,
    reason: "The content lab revokes two preview object URLs before an image reads them; the same on React. Fix in the lab's media fixtures.",
  },
  {
    page: /lab-(storage|perf)\.html/,
    message: /WebSocketTransport|ERR_CONNECTION_REFUSED|websocket|protocol\.connection\.rejected/i,
    reason: "Core labs try the local API server (http://localhost:8000), which the check does not start; one that runs refuses their made-up token.",
  },
]

const args = process.argv.slice(2)
const option = (flag: string) => {
  const index = args.indexOf(flag)
  return index >= 0 ? args[index + 1] : undefined
}
const base = option("--base") ?? "http://localhost:8001"
const waitMs = Number(option("--wait") ?? 3500)
const named = args.filter((arg, index) => !arg.startsWith("--") && !["--base", "--wait"].includes(args[index - 1] ?? ""))
/** Pages checked at a time. */
const AT_ONCE = 4
const root = new URL("..", import.meta.url).pathname
/**
 * Pages with no view code, left out of the default set: the storage lab is
 * framework-free and drives SQLite on OPFS from workers. It provokes errors,
 * which the browser logs; `browser-checks.ts` runs it as a lab.
 */
const skipped = new Set(["lab-storage.html"])
const pages =
  named.length > 0
    ? named
    : ["", "?demo=small", ...readdirSync(root).filter((file) => /^lab-.+\.html$/.test(file) && !skipped.has(file)).sort()]

const browser = await chromium.launch({ channel: "chrome", headless: true })
let failed = 0

const check = async (path: string): Promise<void> => {
  const context = await browser.newContext({ viewport: { width: 1200, height: 900 }, serviceWorkers: "block" })
  const page = await context.newPage()
  const problems: string[] = []
  const note = (text: string) => {
    const line = text.split("\n")[0]!.slice(0, 300)
    if (accepted.some((entry) => entry.page.test(path || "/") && entry.message.test(line))) return
    if (!problems.includes(line)) problems.push(line)
  }
  page.on("pageerror", (error) => note(`page error: ${error.message}`))
  page.on("console", (message) => {
    if (message.type() === "error" || message.type() === "warning") note(`${message.type()}: ${message.text()}`)
  })
  await page.goto(`${base}/${path}`)
  // A busy machine takes longer to draw a page than `waitMs`. One that never draws fails below.
  await page.waitForFunction(() => document.body.querySelectorAll("*").length >= 5, undefined, { timeout: 20_000 }).catch(() => undefined)
  await page.waitForTimeout(waitMs)
  if (path.startsWith("?demo=")) {
    const rows = page.locator('nav [role="option"]')
    for (const index of [1, 2]) {
      await rows.nth(index).click({ timeout: 10_000 })
      await page
        .waitForSelector("[data-message-bubble]", { timeout: 10_000 })
        .catch(() => note(`chat ${index} showed no messages`))
      // Long enough for the code each chat loads after its first paint.
      await page.waitForTimeout(1_000)
    }
    await page.getByRole("button", { name: "Settings", exact: true }).click({ timeout: 10_000 })
    await page.waitForTimeout(500)
    await page.getByRole("link", { name: "Data & Storage" }).click({ timeout: 10_000 })
    await page.getByText("Storage Usage").waitFor({ timeout: 10_000 })
    // The team demo, whose people have names to search for.
    await page.goto(`${base}/new?demo=team`)
    await page.getByRole("button", { name: /^Where/ }).click({ timeout: 20_000 })
    await page.getByRole("menuitemradio").nth(1).click()
    await page.getByRole("button", { name: "Add People" }).click()
    const people = page.getByRole("dialog").getByRole("option")
    await people.first().waitFor({ timeout: 20_000 })
    await page.keyboard.type("noah")
    await people.first().waitFor({ timeout: 20_000 })
    await page.keyboard.press("Escape")
    // An agent's chat: its row under the composer, and all its settings.
    await rows.and(page.locator('[aria-label^="Agent"]')).first().click({ timeout: 10_000 })
    await page.getByRole("group", { name: "agent controls" }).waitFor({ timeout: 10_000 })
    await page.getByRole("button", { name: "Agent Settings" }).click()
    await page.getByRole("dialog", { name: "Agent Settings" }).getByText("Permissions").waitFor({ timeout: 10_000 })
    await page.waitForTimeout(500)
  }
  const unread = await page.evaluate(() => {
    const read = new Set<string>()
    const walk = (rules: CSSRuleList) => {
      for (const rule of Array.from(rules)) {
        if ("cssRules" in rule && (rule as CSSGroupingRule).cssRules) walk((rule as CSSGroupingRule).cssRules)
        for (const match of rule.cssText.matchAll(/var\((--x-[\w-]+)/g)) read.add(match[1]!)
      }
    }
    for (const sheet of Array.from(document.styleSheets)) {
      try {
        walk(sheet.cssRules)
      } catch {
        // A cross-origin sheet; ours are same-origin.
      }
    }
    const set = new Set<string>()
    for (const element of Array.from(document.querySelectorAll<HTMLElement>("[style]"))) {
      for (const name of Array.from(element.style)) if (name.startsWith("--x-")) set.add(name)
    }
    return [...set].filter((name) => !read.has(name))
  })
  for (const name of unread) note(`dynamic style: an element sets ${name}, which no stylesheet reads`)
  const tailsOver = await page.evaluate(
    () =>
      Array.from(document.querySelectorAll("[data-message-bubble] > svg")).filter(
        (tail) => !(Number(getComputedStyle(tail).zIndex) < 0 && getComputedStyle(tail.parentElement!).isolation === "isolate"),
      ).length,
  )
  if (tailsOver > 0) note(`bubble tail: ${tailsOver} paint over their message's content`)
  const elements = await page.evaluate(() => document.body.querySelectorAll("*").length)
  if (elements < 5) note("the page rendered nothing")
  const report = [`${problems.length === 0 ? "ok  " : "FAIL"} ${(path || "/").padEnd(24)} ${String(elements).padStart(6)} elements`, ...problems.map((problem) => `       ${problem}`)]
  console.log(report.join("\n"))
  if (problems.length > 0) failed++
  await context.close()
}

try {
  const waiting = [...pages]
  await Promise.all(
    Array.from({ length: AT_ONCE }, async () => {
      for (let path = waiting.shift(); path !== undefined; path = waiting.shift()) await check(path)
    }),
  )
} finally {
  await browser.close()
}
console.log(`\n${pages.length - failed} of ${pages.length} pages clean`)
process.exit(failed > 0 ? 1 : 0)
