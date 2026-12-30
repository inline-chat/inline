/**
 * Boot the production build the way it is deployed: `tooling/serve.ts` with
 * the hosting headers (the full content policy, Trusted Types enforced), in
 * the installed Google Chrome, signed out. Fails on any page error, any
 * content-policy violation, a page that renders nothing, or a missing file
 * that a cache may keep as missing. Then with the build's files gone for the
 * first loads, as while a deploy swaps two builds: the page has to come back
 * by itself (src/app/boot-guard.js).
 *
 * The browser checks run the development server, which carries no content
 * policy, so they cannot see this. The 0.1 alpha shipped a build that never
 * rendered: Solid's templates assign `innerHTML`, and the policy had no name
 * for them (src/app/trusted-templates.ts).
 *
 *   bun run build && bun tooling/production-boot.ts [--port 8031]
 */

import { spawn } from "node:child_process"
import { existsSync } from "node:fs"
import { chromium } from "playwright-core"

const args = process.argv.slice(2)
const portIndex = args.indexOf("--port")
const port = Number(portIndex >= 0 ? args[portIndex + 1] : 8031)
const base = `http://localhost:${port}`
const root = new URL("..", import.meta.url).pathname

if (!existsSync(`${root}/dist/index.html`)) {
  console.error("There is no build in dist: run `bun run build` first.")
  process.exit(1)
}

const server = spawn("bun", ["tooling/serve.ts", "dist"], {
  cwd: root,
  env: { ...process.env, PORT: String(port) },
  stdio: "inherit",
})

const problems: string[] = []
let elements = 0
try {
  const started = Date.now()
  while (!(await fetch(`${base}/healthz`).then((response) => response.ok).catch(() => false))) {
    if (Date.now() - started > 20_000) throw new Error(`The production server did not answer on ${base} within 20 s.`)
    await new Promise((resolve) => setTimeout(resolve, 200))
  }

  const missing = await fetch(`${base}/assets/none-00000000.js`)
  const kept = missing.headers.get("cache-control")
  if (missing.status !== 404 || kept !== "no-store") problems.push(`a missing file: ${missing.status}, cache-control ${kept}`)

  const browser = await chromium.launch({ channel: "chrome", headless: true })
  try {
    const context = await browser.newContext({ viewport: { width: 1200, height: 900 }, serviceWorkers: "allow" })
    // Service workers stay on: the app registers one, and blocking them removes `navigator.serviceWorker`.
    const page = await context.newPage()
    page.on("pageerror", (error) => problems.push(`page error: ${error.message.split("\n")[0]}`))
    page.on("console", (message) => {
      const text = message.text()
      // Signed out, the app makes no API calls; a policy refusal is what this check is for.
      if (message.type() === "error" && /Trusted|Content Security Policy|Refused/i.test(text)) problems.push(`error: ${text}`)
    })
    await page.goto(`${base}/`)
    await page.waitForTimeout(3000)
    elements = await page.evaluate(() => document.getElementById("root")?.querySelectorAll("*").length ?? 0)
    if (elements < 5) problems.push("the app rendered nothing into #root")

    for (const gone of ["/assets/index-*.js", "/assets/index-*.css"]) {
      // A new visitor: nothing cached. Without its script no service worker comes either.
      const visitor = await browser.newContext({ viewport: { width: 1200, height: 900 }, serviceWorkers: "allow" })
      const page = await visitor.newPage()
      page.on("console", (message) => {
        if (/Trusted|Content Security Policy|Refused/i.test(message.text())) problems.push(`error: ${message.text()}`)
      })
      let loads = 0
      await page.route(`${base}${gone}`, (route) => (++loads <= 2 ? route.fulfill({ status: 404 }) : route.continue()))
      await page.goto(`${base}/`)
      const line = await page.getByText("Loading Inline…").waitFor({ timeout: 2000 }).then(() => true, () => false)
      if (!line) problems.push(`${gone} missing: nothing says so`)
      const back = await page
        .waitForFunction(() => (document.getElementById("root")?.querySelectorAll("*").length ?? 0) > 5 && !document.body.innerText.includes("Loading Inline"), null, { timeout: 15_000 })
        .then(() => true, () => false)
      if (!back) problems.push(`${gone} missing: the page did not come back (${loads} loads)`)
      const kept = await page.evaluate(() => sessionStorage.getItem("inline.boot.retries"))
      if (kept !== null) problems.push(`${gone} missing: the count of loads stays (${kept})`)
      await visitor.close()
    }
  } finally {
    await browser.close()
  }
} finally {
  server.kill("SIGTERM")
}

console.log(`${problems.length === 0 ? "ok  " : "FAIL"} production build, signed out: ${elements} elements in #root`)
for (const problem of [...new Set(problems)]) console.log(`       ${problem}`)
process.exit(problems.length > 0 ? 1 : 0)
