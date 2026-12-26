/**
 * Run a lab page headless in the installed Google Chrome and print its
 * results. Nothing takes focus or needs a browser download.
 *
 *   bun tooling/run-lab.ts timeline                    # against the dev server on :8001
 *   bun tooling/run-lab.ts timeline --dpr 1.5 --seed 7 --query trace=1
 *   bun tooling/run-lab.ts timeline --repeat 3         # three runs, one line each
 *   bun tooling/run-lab.ts timeline --op deleteAnchor  # one operation through `__<name>LabControl`
 *
 * The page must expose `globalThis.__<name>Lab` with `status` ("running",
 * "done" or "error"), `passed`, `failed` and `table`, and start itself from
 * `?run=all`. Exits non-zero when a run fails or times out.
 */

import { chromium } from "playwright-core"

type Snapshot = { status: string; message?: string; passed?: number; failed?: number; table?: string; seed?: number; devicePixelRatio?: number }

const args = process.argv.slice(2)
const name = args.find((arg) => !arg.startsWith("--"))
const option = (flag: string): string | undefined => {
  const index = args.indexOf(flag)
  return index >= 0 ? args[index + 1] : undefined
}
if (!name) {
  console.error("usage: bun tooling/run-lab.ts <lab> [--base url] [--dpr n] [--seed n] [--width n] [--height n] [--query k=v] [--repeat n] [--timeout s]")
  process.exit(2)
}

const base = option("--base") ?? "http://localhost:8001"
const dpr = Number(option("--dpr") ?? 1)
const repeat = Number(option("--repeat") ?? 1)
const timeoutMs = Number(option("--timeout") ?? 300) * 1000
const width = Number(option("--width") ?? 1200)
const height = Number(option("--height") ?? 900)
const op = option("--op")
const params = new URLSearchParams(op ? {} : { run: "all" })
const seed = option("--seed")
if (seed) params.set("seed", seed)
for (const [index, arg] of args.entries()) {
  if (arg !== "--query") continue
  const [key, value = ""] = (args[index + 1] ?? "").split("=")
  if (key) params.set(key, value)
}
const global = `__${name.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase())}Lab`
const pageName = name === "chat-info" ? "chatinfo" : name

const browser = await chromium.launch({ channel: "chrome", headless: true })
let failures = 0
try {
  for (let run = 0; run < repeat; run++) {
    const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: dpr, serviceWorkers: "block" })
    const page = await context.newPage()
    const errors: string[] = []
    page.on("pageerror", (error) => errors.push(error.message))
    await page.goto(`${base}/lab-${pageName}.html?${params}`)
    if (op) {
      // One operation: start it through the control API and read the same snapshot.
      await page.waitForFunction((key) => key in globalThis, `${global}Control`)
      await page.evaluate(
        ([key, name]) => {
          const control = (globalThis as unknown as Record<string, Record<string, () => Promise<unknown>>>)[key!]!
          void control[name!]!().catch(() => undefined)
        },
        [`${global}Control`, op],
      )
      await page.waitForTimeout(200)
    }
    const started = Date.now()
    let snapshot: Snapshot | undefined
    while (Date.now() - started < timeoutMs) {
      snapshot = await page.evaluate((key) => {
        const lab = (globalThis as Record<string, unknown>)[key] as Snapshot | undefined
        return lab
          ? { status: lab.status, message: lab.message, passed: lab.passed, failed: lab.failed, table: lab.table, seed: lab.seed, devicePixelRatio: lab.devicePixelRatio }
          : undefined
      }, global)
      if (snapshot && snapshot.status !== "running" && snapshot.status !== "idle") break
      await page.waitForTimeout(500)
    }
    const done = snapshot?.status === "done"
    if (!done || (snapshot?.failed ?? 0) > 0 || errors.length > 0) failures++
    if (repeat > 1) {
      console.log(`run ${run + 1}: ${snapshot?.status ?? "no lab"} passed ${snapshot?.passed ?? 0} failed ${snapshot?.failed ?? 0}${done ? "" : ` (${snapshot?.message ?? "timed out"})`}`)
      if ((snapshot?.failed ?? 0) > 0) console.log(failedRows(snapshot?.table))
    } else {
      console.log(snapshot?.table ?? `no results: ${snapshot?.message ?? "the lab did not start"}`)
      console.log(`\n${snapshot?.status ?? "no lab"}: passed ${snapshot?.passed ?? 0}, failed ${snapshot?.failed ?? 0} (seed ${snapshot?.seed ?? "?"}, device pixel ratio ${snapshot?.devicePixelRatio ?? "?"})`)
    }
    if (errors.length > 0) console.log(`page errors:\n  ${errors.join("\n  ")}`)
    await context.close()
  }
} finally {
  await browser.close()
}
process.exit(failures > 0 ? 1 : 0)

function failedRows(table: string | undefined): string {
  if (!table) return ""
  const [header, ...rows] = table.split("\n")
  return [header, ...rows.filter((row) => /\bfail\b/i.test(row))].join("\n")
}
