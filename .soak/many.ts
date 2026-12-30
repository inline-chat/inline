// Several checks one after another with one build, each in a world of its own (home, database, ports). SOAK_AGENT names the group.
import { spawnSync } from "node:child_process"
import { mkdirSync } from "node:fs"
import { join } from "node:path"
const groups: Record<string, [string, Record<string, string>][]> = {
  first: [["person", {}], ["background", {}], ["two", { SOAK_ROUNDS: "40" }]],
  dm: [["starting-dm", { SOAK_AGENT: "claude", SOAK_ROUNDS: "150" }]],
  threads: [["starting-threads", { SOAK_AGENT: "codex", SOAK_ROUNDS: "100" }]],
  picks: [["picks", { SOAK_KINDS: "claude,codex" }], ["picks", { SOAK_KINDS: "claude,codex", SOAK_OWN: "1" }]],
}
const list = groups[process.env.SOAK_AGENT!]!, ends: string[] = [], base = process.env.SOAK_HOME!, url = process.env.SOAK_DATABASE_URL!
for (const [i, [what, vars]] of list.entries()) {
  const env: Record<string, string | undefined> = { ...process.env, SOAK_AGENT: "claude", SOAK_HOME: join(base, `w${i}`), SOAK_DATABASE_URL: `${url}_${i}`, SOAK_PORT: String(8460 + 20 * i), ...vars }
  mkdirSync(env.SOAK_HOME!, { recursive: true }); console.log(`=== ${what} ${JSON.stringify(vars)}`)
  const r = spawnSync("bun", ["--no-env-file", join(import.meta.dir, `${what}.ts`)], { env, stdio: "inherit" }); ends.push(`${what} ${r.status}`)
}
console.log(`=== ended: ${ends.join(", ")}`); process.exit(ends.every((e) => / 0$/.test(e)) ? 0 : 1)
