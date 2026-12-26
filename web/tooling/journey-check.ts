/**
 * What a person does all day, in the demo account and the installed Google
 * Chrome (headless): send, edit and type on, reply, leave a draft and come
 * back to it, find a chat, change a setting, send without a network, and all
 * of it again after a reload. Every step waits for what is on screen, so a
 * failure is a step that never happened, and a picture of it is saved.
 *
 *   bun tooling/journey-check.ts --base http://localhost:8001 [--pictures <dir>] [--repeat <n>]
 */

import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { chromium, type Page } from "playwright-core"

const option = (flag: string) => {
  const index = process.argv.indexOf(flag)
  return index >= 0 ? process.argv[index + 1] : undefined
}
const base = option("--base") ?? "http://localhost:8001"
const pictures = option("--pictures") ?? mkdtempSync(join(tmpdir(), "inline-journey-"))
const repeat = Number(option("--repeat") ?? 1)
/** For one thing to show up. A busy machine takes several times what a person waits. */
const PATIENCE = 20_000

const LAUNCH = "/c/1001?demo=team"

const actions = (page: Page) => {
  const composer = page.locator("[contenteditable=true]").last()
  const bubble = (text: string) => page.locator("[data-message-bubble]", { hasText: text })
  const row = (title: string) => page.locator('nav [role="option"]', { hasText: title }).first()
  const holds = async (text: string, patience = PATIENCE) => {
    const start = Date.now()
    for (;;) {
      const now = (await composer.innerText()).trim()
      if (now === text) return
      if (Date.now() - start > patience) throw new Error(`The composer holds ${JSON.stringify(now)}, not ${JSON.stringify(text)}`)
      await page.waitForTimeout(50)
    }
  }
  const one = async (text: string, times = 1) => {
    await bubble(text).first().waitFor({ timeout: PATIENCE })
    const count = await bubble(text).count()
    if (count !== times) throw new Error(`${count} messages say ${JSON.stringify(text)}`)
  }
  const type = async (text: string) => {
    await composer.click()
    await page.keyboard.type(text)
  }
  return { composer, bubble, row, holds, one, type }
}

/** The demo's server is in the page, so the browser's own offline switch does not cut it off: its own does. */
const network = async (page: Page, online: boolean) => {
  const result = await page.evaluate(
    (online) => (globalThis as unknown as { __inlineDemo: { send(command: object): Promise<{ ok: boolean; error?: string }> } }).__inlineDemo.send({ kind: "network", online }),
    online,
  )
  if (!result.ok) throw new Error(`The demo's network did not change: ${result.error}`)
}

type Actions = ReturnType<typeof actions>
type Step = [name: string, run: (page: Page, act: Actions) => Promise<unknown>]

const steps: Step[] = [
  ["a chat opens at its link", async (page, { bubble }) => {
    await page.goto(`${base}${LAUNCH}`)
    await bubble("One thing before we freeze").waitFor({ timeout: 60_000 })
  }],
  ["a message is sent", async (page, { type, one, holds }) => {
    await type("journey text")
    await page.keyboard.press("Enter")
    await one("journey text")
    await holds("")
  }],
  ["Up edits it, and what is typed right after Return is the next message", async (page, { one, holds, bubble }) => {
    // Until the message is sent there is nothing of it to edit.
    const start = Date.now()
    for (;;) {
      await page.keyboard.press("ArrowUp")
      if (await holds("journey text", 300).then(() => true, () => false)) break
      await page.keyboard.press("Escape")
      if (Date.now() - start > PATIENCE) throw new Error("Up never opened the message")
    }
    await page.keyboard.press("End")
    await page.keyboard.type(" changed")
    await page.keyboard.press("Enter")
    await page.keyboard.type("typed on")
    await one("journey text changed")
    await holds("typed on")
    await page.keyboard.press("Enter")
    await one("typed on")
    if ((await bubble("journey text changed").count()) !== 1) throw new Error("The edit was lost")
  }],
  ["a reply names what it answers", async (page, { bubble, one }) => {
    await bubble("journey text changed").click({ button: "right" })
    await page.getByRole("menuitem", { name: "Reply", exact: true }).click()
    await page.keyboard.type("the answer")
    await page.keyboard.press("Enter")
    await one("the answer")
    await bubble("the answer").getByText("journey text changed").waitFor({ timeout: PATIENCE })
  }],
  ["a draft stays with its chat", async (page, { type, row, holds }) => {
    await type("half a draft")
    await row("Ava Chen").click()
    await page.waitForURL((url) => !url.pathname.endsWith("/1001"), { timeout: PATIENCE })
    await holds("")
    await row("Launch week").click()
    await page.waitForURL((url) => url.pathname.endsWith("/1001"), { timeout: PATIENCE })
    await holds("half a draft")
  }],
  ["typing, leaving, coming back and sending in a hurry loses nothing and sends nothing twice", async (page, { type, row, one, holds, composer }) => {
    const visit = async (title: "Launch week" | "Ava Chen") => {
      await row(title).click()
      await page.waitForURL((url) => url.pathname.endsWith("/1001") === (title === "Launch week"), { timeout: PATIENCE })
    }
    await visit("Launch week")
    await holds("half a draft")
    await composer.click()
    await page.keyboard.press("ControlOrMeta+a")
    await page.keyboard.press("Backspace")
    for (let round = 0; round < 8; round++) {
      await type(`hurry ${round} sent`)
      await page.keyboard.press("Enter")
      await page.keyboard.type(`hurry ${round} left`)
      await visit("Ava Chen")
      await visit("Launch week")
      await holds(`hurry ${round} left`)
      await composer.click()
      await page.keyboard.press("ControlOrMeta+ArrowDown")
      await page.keyboard.type(" and back")
      await page.keyboard.press("Enter")
      await visit("Ava Chen")
      await visit("Launch week")
      await holds("")
    }
    for (let round = 0; round < 8; round++) for (const said of [`hurry ${round} sent`, `hurry ${round} left and back`]) await one(said)
    await type("half a draft")
  }],
  ["the messages and the draft are there after a reload", async (page, { one, holds }) => {
    await page.waitForTimeout(1_000)
    await page.reload()
    await one("typed on")
    await one("the answer")
    // The message, and the reply that quotes it.
    await one("journey text changed", 2)
    await holds("half a draft")
  }],
  ["a message written without a network goes out once", async (page, { type, one, holds, composer }) => {
    await composer.click()
    await page.keyboard.press("ControlOrMeta+A")
    await page.keyboard.press("Backspace")
    await holds("")
    await network(page, false)
    await type("from the train")
    await page.keyboard.press("Enter")
    await one("from the train")
    // Not sent: with a connection it would be by now.
    await page.waitForTimeout(1000)
    await page.locator("[data-message-bubble]", { hasText: "from the train" }).locator('[aria-label="Sending"]').waitFor({ timeout: PATIENCE })
    await network(page, true)
    await page.waitForFunction(
      () => {
        const bubbles = Array.from(document.querySelectorAll("[data-message-bubble]"))
        const mine = bubbles.filter((bubble) => bubble.textContent?.includes("from the train"))
        return mine.length === 1 && !mine[0]!.querySelector('[aria-label="Sending"]')
      },
      undefined,
      { timeout: PATIENCE },
    )
  }],
  ["Quick Search opens a chat", async (page, { composer }) => {
    await page.keyboard.press("ControlOrMeta+K")
    const search = page.getByRole("combobox").first()
    await search.waitFor({ timeout: PATIENCE })
    await page.keyboard.type("Ava Chen")
    await page.getByRole("dialog").getByRole("option", { name: /Ava Chen/ }).first().waitFor({ timeout: PATIENCE })
    await page.keyboard.press("Enter")
    await page.waitForURL((url) => !url.pathname.endsWith("/1001"), { timeout: PATIENCE })
    await composer.waitFor({ timeout: PATIENCE })
  }],
  ["a setting is kept after a reload", async (page) => {
    await page.goto(`${base}/settings/appearance?demo=team`)
    const dark = page.getByRole("radio", { name: "Dark" })
    await dark.click({ timeout: 60_000 })
    await page.reload()
    await dark.waitFor({ timeout: 60_000 })
    if ((await dark.getAttribute("aria-checked")) !== "true" && !(await dark.isChecked().catch(() => false))) throw new Error("The theme is not dark any more")
  }],
  ["a phone shows one chat, goes back to the list and into another", async (page, { bubble, row, composer }) => {
    await page.setViewportSize({ width: 390, height: 780 })
    await page.goto(`${base}${LAUNCH}`)
    await bubble("from the train").waitFor({ timeout: 60_000 })
    const wide = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)
    if (wide > 0) throw new Error(`The page is ${wide} px wider than the screen`)
    await page.getByRole("button", { name: "Back to Chats" }).click({ timeout: PATIENCE })
    await row("Ava Chen").click({ timeout: PATIENCE })
    await page.waitForURL((url) => url.pathname.startsWith("/c/") && !url.pathname.endsWith("/1001"), { timeout: PATIENCE })
    await composer.waitFor({ timeout: PATIENCE })
  }],
]

const browser = await chromium.launch({ channel: "chrome", headless: true, args: ["--mute-audio"] })
let failed = 0
try {
  for (let run = 1; run <= repeat; run++) {
    const context = await browser.newContext({ viewport: { width: 1280, height: 820 }, serviceWorkers: "block" })
    const page = await context.newPage()
    const errors: string[] = []
    page.on("pageerror", (error) => errors.push(error.message))
    if (repeat > 1) console.log(`run ${run}`)
    for (const [index, [name, go]] of steps.entries()) {
      const start = Date.now()
      const problem = await go(page, actions(page)).then(() => errors.splice(0).join(" | "), (error: unknown) => String(error).split("\n")[0]!)
      console.log(`${problem ? "FAIL" : "ok  "} ${name} (${Date.now() - start} ms)${problem ? `: ${problem}` : ""}`)
      if (!problem) continue
      failed++
      const picture = join(pictures, `${run}-${index + 1}.png`)
      await page.screenshot({ path: picture }).then(() => console.log(`     ${picture}`), () => undefined)
      // Every step starts where the one before it ended.
      break
    }
    await context.close()
  }
} finally {
  await browser.close()
}
process.exit(failed > 0 ? 1 : 0)
