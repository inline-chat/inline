/**
 * A seeded random person at the demo account, headless in the installed
 * Google Chrome: clicks and right clicks on what can be pressed, keys, typing,
 * scrolling, back and forward, each checked right after.
 *
 *   bun run monkey --base http://localhost:8011 --seed 7 --steps 400
 *   bun run monkey --base ... --seed 1,2,3 --width 390 --height 844 --dark
 *
 * It fails on a page error, a console error or warning, something Escape
 * cannot close, focus lost to the page, a page wider than its window, an empty
 * page, a control with no name, and words such as "undefined" on screen. Each
 * kind of failure is printed once, with the seed, the last steps and a picture.
 *
 * A seed makes the same choices, but the app answers in its own time: to see a
 * failure again, run its seed a few times. Needs a development server (Solid
 * reports mistakes only there).
 */

import { mkdirSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { chromium, type Page } from "playwright-core"

const args = process.argv.slice(2)
const option = (name: string, fallback: string) => {
  const at = args.indexOf(`--${name}`)
  return at >= 0 ? args[at + 1]! : fallback
}
const base = option("base", "http://localhost:8021")
const seeds = option("seed", String(Math.floor(Math.random() * 1_000_000))).split(",").map(Number)
const steps = Number(option("steps", "300"))
const viewport = { width: Number(option("width", "1280")), height: Number(option("height", "820")) }
const pictures = option("pictures", join(tmpdir(), "inline-web-monkey"))

/** Known failures, each with the reason it is accepted. Keep this short. */
const accepted: { what: RegExp; reason: string }[] = [
  {
    what: /Service Worker registration blocked|reading 'addEventListener'/,
    reason: "Playwright's own stand-in for the service worker it blocks.",
  },
  {
    what: /language detection model was required but not available/,
    reason: "Chrome's own note where it has not downloaded the model; the app then translates without knowing the language.",
  },
]

/** What a run must not press: it ends the demo session or leaves the page. */
const NEVER = /sign out|log out|reload|update now|start over/i
const KEYS = [
  ...["Escape", "Enter", "Tab", "Shift+Tab", "Space", "Backspace", "Delete", "Shift+F10", "?"],
  ...["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End", "PageUp", "PageDown", "Alt+ArrowDown", "Alt+ArrowUp"],
  ...["k", "f", "n", ",", "/", "b", "Shift+m", "[", "]", "z", "a"].map((key) => `ControlOrMeta+${key}`),
]
const WORDS = ["hello", "ok", "@", "@no", ":smi", "/", "/st", "**bold** ", "`code`", "سلام", "👍", "https://example.com ", "a very long word ".repeat(12)]

const mulberry32 = (seed: number) => {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

type Target = { id: number; label: string; kind: string; x: number; y: number }
/** Everything on screen, and not covered, that a person could press. */
const targets = (page: Page) =>
  page.evaluate(() => {
    const roles = ["button", "menuitem", "menuitemcheckbox", "menuitemradio", "option", "tab", "switch", "radio", "checkbox"]
    const pressable = ["button", "a[href]", "input", "textarea", "select", "[contenteditable=true]", "[data-message-bubble]", ...roles.map((role) => `[role=${role}]`)]
    const found: Target[] = []
    for (const element of document.querySelectorAll<HTMLElement>(pressable.join())) {
      if ((element as HTMLButtonElement).disabled || element.getAttribute("aria-disabled") === "true" || element.closest("[inert]")) continue
      const box = element.getBoundingClientRect()
      if (box.width < 2 || box.height < 2) continue
      const x = Math.min(innerWidth - 1, Math.max(0, box.x + box.width / 2))
      const y = box.y + Math.min(box.height / 2, 200)
      if (y < 0 || y >= innerHeight || box.right < 0 || box.x > innerWidth) continue
      const top = document.elementFromPoint(x, y)
      // Its own content, or the label around it: not a row scrolled out of its list, where the dialog behind is hit.
      if (!top || !(element.contains(top) || top === element.parentElement)) continue
      const name = element.getAttribute("aria-label") || element.title || element.innerText || (element as HTMLInputElement).placeholder || ""
      const kind = element.dataset.messageBubble !== undefined ? "message" : (element.getAttribute("role") ?? element.tagName.toLowerCase())
      found.push({ id: found.length, label: name.replace(/\s+/g, " ").trim().slice(0, 50), kind, x, y })
    }
    return found
  })

/** What is wrong with the page as it stands. */
const look = (page: Page) =>
  page.evaluate(() => {
    const wrong: string[] = []
    const shown = (element: HTMLElement) => element.checkVisibility({ checkVisibilityCSS: true, checkOpacity: true }) && !element.closest("[inert],[aria-hidden=true]")
    if (document.documentElement.scrollWidth > innerWidth + 1) wrong.push(`the page is ${document.documentElement.scrollWidth} px wide in a window of ${innerWidth}`)
    if (scrollX || scrollY) wrong.push(`the page itself scrolled to ${scrollX},${scrollY}`)
    for (const element of document.querySelectorAll<HTMLElement>("main,section,header,aside,nav,footer,[role=dialog],[role=menu],[role=toolbar]")) {
      const box = element.getBoundingClientRect()
      if (box.width && box.height && (box.right > innerWidth + 2 || box.x < -2) && shown(element)) {
        wrong.push(`outside the window: ${element.tagName.toLowerCase()} "${element.getAttribute("aria-label") ?? ""}" at ${Math.round(box.x)} to ${Math.round(box.right)}`)
      }
    }
    const text = document.body.innerText
    if (text.trim().length < 10) wrong.push("the page is empty")
    const word = /\b(undefined|NaN|\[object \w+\]|Invalid Date)\b/.exec(text)
    if (word) wrong.push(`on screen: ${word[0]}`)
    for (const element of document.querySelectorAll<HTMLElement>("button,a[href],[role=button],[role=menuitem],input,textarea,[contenteditable=true],[role=dialog],[role=menu],[role=listbox]")) {
      if (!element.offsetWidth || !shown(element)) continue
      const named =
        element.getAttribute("aria-label") ||
        element.getAttribute("aria-labelledby") ||
        element.title ||
        element.innerText?.trim() ||
        (element as HTMLInputElement).placeholder ||
        (element as HTMLInputElement).labels?.length ||
        element.querySelector("img[alt]:not([alt=''])")
      if (!named) wrong.push(`no name: ${element.outerHTML.replace(/ class="[^"]*"/g, "").slice(0, 140)}`)
    }
    // Tab from the last control, or Shift+Tab from the first, leaves the page for the browser's own controls.
    const active = document.activeElement
    const stops = [...document.querySelectorAll<HTMLElement>("*")].filter((element) => element !== active && element.tabIndex >= 0 && !element.matches(":disabled") && shown(element))
    const beside = (side: number) => stops.some((stop) => active !== null && active.compareDocumentPosition(stop) & side)
    return {
      wrong,
      noFocus: !active || active === document.body,
      leaves: { Tab: !beside(Node.DOCUMENT_POSITION_FOLLOWING), "Shift+Tab": !beside(Node.DOCUMENT_POSITION_PRECEDING) } as Record<string, boolean>,
    }
  })

/** What is still open after Escape, over and over. The toasts' place is always there. */
const stillOpen = (page: Page) =>
  page.evaluate(() =>
    [...document.querySelectorAll<HTMLElement>("[role=menu],[role=dialog],[role=alertdialog],[popover]:popover-open")]
      .filter((element) => element.getAttribute("aria-label") !== "Notifications" && element.offsetWidth && getComputedStyle(element).visibility !== "hidden")
      .map((element) => `${element.getAttribute("role")} "${element.getAttribute("aria-label") ?? element.textContent?.slice(0, 60)}"`),
  )

mkdirSync(pictures, { recursive: true })
const browser = await chromium.launch({ channel: "chrome", headless: true, args: ["--mute-audio"] })
/** Each kind of failure, and how often it was seen. */
const failures = new Map<string, number>()

const run = async (seed: number) => {
  const random = mulberry32(seed)
  const pick = <T>(list: readonly T[]): T => list[Math.floor(random() * list.length)]!
  const context = await browser.newContext({ viewport, colorScheme: args.includes("--dark") ? "dark" : "light", serviceWorkers: "block", acceptDownloads: false })
  const page = await context.newPage()
  page.setDefaultTimeout(10_000)
  const log: string[] = []

  const fail = async (what: string) => {
    if (accepted.some((known) => known.what.test(what))) return
    const kind = what.replace(/\d+/g, "#").slice(0, 150)
    failures.set(kind, (failures.get(kind) ?? 0) + 1)
    if (failures.get(kind)! > 1) return
    const picture = join(pictures, `${seed}-${log.length}.png`)
    await page.screenshot({ path: picture }).catch(() => {})
    console.log(`\nseed ${seed}, step ${log.length}: ${what}\n  picture: ${picture}\n  last steps:\n    ${log.slice(-12).join("\n    ")}`)
  }

  const said: string[] = []
  page.on("pageerror", (error) => said.push(`page error: ${error.message.slice(0, 300)}`))
  page.on("console", (message) => {
    if (message.type() === "error" || message.type() === "warning") said.push(`console ${message.type()}: ${message.text().slice(0, 300)}`)
  })
  page.on("dialog", (dialog) => {
    said.push(`the browser's own dialog: ${dialog.message()}`)
    void dialog.dismiss()
  })
  // A link may open a page of its own, and a button the file picker: neither is this app.
  context.on("page", (other) => void other.close().catch(() => {}))
  page.on("filechooser", () => {})

  const press = async () => {
    const all = (await targets(page)).filter((target) => !NEVER.test(target.label))
    if (all.length === 0) return fail("nothing to press")
    // Half the time by kind first, so a menu's few items are pressed as often as the many rows.
    const kind = random() < 0.5 ? pick([...new Set(all.map((target) => target.kind))]) : undefined
    const target = pick(kind ? all.filter((one) => one.kind === kind) : all)
    const button = random() < (target.kind === "message" ? 0.7 : 0.12) ? "right" : "left"
    log.push(`${button} click ${target.kind} "${target.label}"`)
    await page.mouse.click(target.x, target.y, { button })
  }
  const act = async () => {
    const dice = random()
    if (dice < 0.62) return press()
    if (dice < 0.82) {
      const key = pick(KEYS)
      log.push(`key ${key}`)
      return page.keyboard.press(key)
    }
    if (dice < 0.92) {
      const words = pick(WORDS)
      log.push(`type ${words.slice(0, 20)}`)
      return page.keyboard.type(words)
    }
    if (dice < 0.96) {
      log.push("scroll")
      await page.mouse.move(viewport.width * (0.2 + random() * 0.7), viewport.height / 2)
      return page.mouse.wheel(0, (random() - 0.6) * 3_000)
    }
    log.push(dice < 0.98 ? "back" : "forward")
    // Not back past the first page: that is the browser's own empty one.
    return page.evaluate((by) => ((globalThis as { navigation?: { currentEntry: { index: number } } }).navigation!.currentEntry.index + by < 0 ? undefined : history.go(by)), dice < 0.98 ? -1 : 1)
  }

  await page.goto(`${base}/c/1001?demo=team&storage=memory`, { timeout: 60_000 })
  await page.locator("[data-message-bubble]").first().waitFor({ timeout: 60_000 })
  for (let step = 0; step < steps; step++) {
    const before = await look(page)
    await act().catch((error) => fail(`the step failed: ${String(error).slice(0, 160)}`))
    await page.waitForTimeout(120 + random() * 200)
    if (!page.url().startsWith(base)) {
      await fail(`left the app for ${page.url()}`)
      await page.goto(`${base}/c/1001?demo=team&storage=memory`)
      continue
    }
    let now = await look(page)
    if (now.noFocus && !before.noFocus) {
      // A closing menu gives the focus back when its animation ends.
      await page.waitForTimeout(700)
      now = await look(page)
      if (now.noFocus && !before.leaves[log.at(-1)!.replace("key ", "")]) await fail(`focus lost to the page after ${log.at(-1)}`)
    }
    for (const what of [...now.wrong, ...said.splice(0)]) await fail(what)
    if (step % 25 === 24) {
      for (let i = 0; i < 6; i++) {
        await page.keyboard.press("Escape")
        await page.waitForTimeout(150)
      }
      await page.waitForTimeout(400)
      log.push("Escape, six times")
      for (const what of await stillOpen(page)) await fail(`still open after six Escapes: ${what}`)
    }
  }
  console.log(`seed ${seed}: ${steps} steps`)
  await context.close()
}

try {
  for (const seed of seeds) await run(seed).catch((error) => failures.set(`seed ${seed} stopped: ${String(error).slice(0, 300)}`, 1))
} finally {
  await browser.close()
}
if (failures.size > 0) {
  console.log("\nFailures, by how often:")
  for (const [what, count] of [...failures].sort((a, b) => b[1] - a[1])) console.log(`${String(count).padStart(5)}  ${what}`)
}
process.exit(failures.size > 0 ? 1 : 0)
