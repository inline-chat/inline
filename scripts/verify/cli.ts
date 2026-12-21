#!/usr/bin/env bun
// bun run verify <command>. See scripts/verify/README.md.
import { readdirSync } from "node:fs"
import { join } from "node:path"
import { apiBaseUrl, dbName, down, healthy, outboxDir, portOwner, reset, serverLog, serverPid, tail, up } from "./lib/stack.ts"
import { runScenario, type Scenario } from "./lib/scenario.ts"

const [command = "help", ...rest] = process.argv.slice(2)
const flag = (name: string) => rest.includes(`--${name}`)
const option = (name: string) => {
  const i = rest.indexOf(`--${name}`)
  return i >= 0 ? rest[i + 1] : undefined
}

const scenariosDir = join(import.meta.dir, "scenarios")
const scenarioNames = () => readdirSync(scenariosDir).filter((f) => f.endsWith(".ts")).map((f) => f.slice(0, -3)).sort()
const loadScenario = async (name: string): Promise<Scenario> => (await import(join(scenariosDir, `${name}.ts`))).scenario

const help = `verify: local end-to-end verification kit

  up [--watch] [--fresh]   start the stack: ${dbName} database (created + migrated) and a dev server on
                           ${apiBaseUrl} with the dev outbox on (emails and pushes go to files)
  down                     stop the server
  reset                    stop, drop ${dbName}, clear the outbox and saved accounts
  status                   what is running
  logs [n]                 last n server log lines
  run <scenario...|all> [--sim <udid>] [--keep-up]
                           run scenarios against the stack (starts it if needed); writes proof to
                           .verify/runs/<time>-<scenario>/report.md; exit code 1 on any failure
  list                     scenarios
  sim <subcommand>         iOS simulator tools: bun run verify sim help

scenarios: ${scenarioNames().join(", ")}`

switch (command) {
  case "up":
    await up({ watch: flag("watch"), fresh: flag("fresh") })
    break
  case "down":
    await down()
    break
  case "reset":
    await reset()
    break
  case "status": {
    console.log(`server: ${serverPid() ? `pid ${serverPid()}` : "not ours"}, port ${portOwner()}, healthy ${await healthy()}`)
    console.log(`db: ${dbName}  outbox: ${outboxDir}  log: ${serverLog}`)
    break
  }
  case "logs":
    console.log(tail(serverLog, Number(rest[0] ?? 80)))
    break
  case "list":
    for (const name of scenarioNames()) console.log(`${name}: ${(await loadScenario(name)).title}`)
    break
  case "run": {
    const names = rest.filter((a, i) => !a.startsWith("--") && rest[i - 1] !== "--sim")
    const selected = names.includes("all") ? scenarioNames() : names
    if (selected.length === 0) throw new Error(`name a scenario: ${scenarioNames().join(", ")}`)
    const wasUp = !!serverPid() && (await healthy())
    await up({ log: (s) => console.log(`[stack] ${s}`) })
    const results = []
    for (const name of selected) results.push({ name, ...(await runScenario(await loadScenario(name), { sim: option("sim") })) })
    if (!wasUp && !flag("keep-up")) await down({ log: (s) => console.log(`[stack] ${s}`) })
    console.log("\n" + results.map((r) => `${r.ok ? "PASS" : "FAIL"}  ${r.name}  ${r.dir}/report.md`).join("\n"))
    process.exitCode = results.every((r) => r.ok) ? 0 : 1
    break
  }
  case "sim": {
    const { simCommand } = await import("./lib/sim.ts")
    await simCommand(rest)
    break
  }
  default:
    console.log(help)
}
// The SDK keeps sockets and timers; a finished command should not hang on them.
process.exit(process.exitCode ?? 0)
