// Refreshes the shard timing record from a full server test run's reports:
//   gh run download <main run id> -n server-test-results -D /tmp/results
//   bun server/scripts/update-test-timings.ts /tmp/results
// Each file's weight moves halfway toward the new measurement so one noisy run
// cannot swing the split; files the run did not report are dropped.
import { readFileSync, readdirSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { loadTimings, timingsPath } from "./test-shards"

const root = resolve(process.argv[2] ?? "")
if (!process.argv[2]) throw new Error("Usage: bun server/scripts/update-test-timings.ts <server-test-results directory>")
const measured: Record<string, number> = {}
for (const entry of readdirSync(root, { recursive: true })) {
  if (typeof entry !== "string" || !/(^|\/)bun-[^/]*\/bun-\d+-timings\.json$/.test(entry)) continue
  const report = JSON.parse(readFileSync(join(root, entry), "utf8")) as { files?: Record<string, number> }
  for (const [file, ms] of Object.entries(report.files ?? {})) measured[file] = Math.round(ms)
}
const count = Object.keys(measured).length
if (count < 100) throw new Error(`Only ${count} bun-lane files reported in ${root}; refusing to replace the record with a partial run.`)
const previous = loadTimings()
const files = Object.fromEntries(Object.keys(measured).sort().map((file) => {
  const old = previous[file]
  return [file, old === undefined ? measured[file]! : Math.round((old + measured[file]!) / 2)]
}))
writeFileSync(timingsPath, `${JSON.stringify({ version: 1, files }, null, 1)}\n`)
console.info(`Wrote ${count} file timings to ${timingsPath}.`)
