/**
 * What is on screen stays there: on a reload of a chat seen before, and when
 * going back and forth between two chats in memory, nothing listed below may
 * be missing from a painted frame, from the first one with messages on. What
 * goes for a frame and comes back is a blink no unit test sees.
 *
 *   bun tooling/steady-check.ts --base http://localhost:8001
 */

import { chromium } from "playwright-core"

const baseIndex = process.argv.indexOf("--base")
const base = baseIndex >= 0 ? process.argv[baseIndex + 1] : "http://localhost:8001"

/** Two threads of the demo, each with several people. */
const CHATS = ["1001", "1003"]
const other = (chat: string) => CHATS.find((one) => one !== chat)!

const LISTED = {
  messages: "[data-message-bubble]",
  "sidebar rows": "[data-sidebar-key]",
  "the chat's title": "h1",
  "the faces in the header": 'button[aria-label$="participants, Chat Info"]',
  "the header's buttons": 'button[aria-label="More"]',
  "the message field": "[contenteditable=true]",
}

type Watch = { frames: number; missing: Record<string, number>; begun: boolean }

/** Runs in the page, on every load: looks right after each paint. */
const watch = (listed: Record<string, string>) => {
  const seen: Watch = { frames: 0, missing: {}, begun: false }
  ;(globalThis as unknown as { steady: Watch }).steady = seen
  const shown = (selector: string) =>
    Array.from(document.querySelectorAll(selector)).some((element) => {
      const box = element.getBoundingClientRect()
      return box.width > 0 && box.bottom > 0 && box.top < innerHeight && element.checkVisibility({ opacityProperty: true, visibilityProperty: true })
    })
  const channel = new MessageChannel()
  const next = () => requestAnimationFrame(() => channel.port2.postMessage(0))
  channel.port1.onmessage = () => {
    seen.begun ||= shown(listed["messages"]!)
    if (seen.begun) {
      seen.frames++
      for (const [name, selector] of Object.entries(listed)) if (!shown(selector)) seen.missing[name] = (seen.missing[name] ?? 0) + 1
    }
    next()
  }
  next()
}

const browser = await chromium.launch({ channel: "chrome", headless: true })
let failed = 0
try {
  const context = await browser.newContext({ viewport: { width: 1280, height: 820 }, serviceWorkers: "block" })
  const page = await context.newPage()
  page.setDefaultTimeout(30_000)
  await page.addInitScript(watch, LISTED)

  const ready = async () => {
    for (const selector of Object.values(LISTED)) await page.locator(selector).first().waitFor()
  }
  const found = () => page.evaluate(() => (globalThis as unknown as { steady: Watch }).steady)
  const check = async (what: string) => {
    const { frames, missing } = await found()
    const ok = frames > 0 && Object.keys(missing).length === 0
    if (!ok) failed++
    const told = Object.entries(missing).map(([name, count]) => `${name} missing in ${count}`)
    console.log(`${ok ? "ok  " : "FAIL"} ${what}: ${frames} frames${ok ? "" : `, ${told.join(", ") || "none with messages"}`}`)
  }
  const errors: string[] = []
  page.on("pageerror", (error) => errors.push(error.message))
  const title = () => page.locator("h1").first().textContent()
  const titles: Record<string, string> = {}
  const open = async (chat: string) => {
    await page.locator(`[data-sidebar-key="dialog:-${chat}"]`).click()
    await page.waitForURL((url) => url.pathname === `/c/${chat}`)
    // Its own title, not that of the chat before it.
    await page.waitForFunction(([last]) => document.querySelector("h1")?.textContent !== last, [titles[other(chat)]])
    titles[chat] = (await title()) ?? ""
  }

  await page.goto(`${base}/c/${CHATS[0]}?demo=team`)
  await ready()
  // The first screen is saved when the page hides, by code that comes when the page is idle.
  await page.waitForTimeout(2_000)
  for (let i = 1; i <= 2; i++) {
    await page.reload()
    await ready()
    await page.waitForTimeout(1_000)
    await check(`reload ${i}`)
  }

  titles[CHATS[0]!] = (await title()) ?? ""
  for (const chat of [CHATS[1]!, CHATS[0]!]) {
    await open(chat)
    await ready()
    await page.waitForTimeout(700)
  }
  await page.evaluate(() => Object.assign((globalThis as unknown as { steady: Watch }).steady, { frames: 0, missing: {} }))
  for (let i = 0; i < 6; i++) {
    await open(CHATS[(i + 1) % 2]!)
    await page.waitForTimeout(150)
  }
  await check("six switches between two chats")
  if (errors.length > 0) {
    failed++
    console.log(`FAIL errors in the page: ${errors.join(" | ")}`)
  }
} finally {
  await browser.close()
}
process.exit(failed ? 1 : 0)
