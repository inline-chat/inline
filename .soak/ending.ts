// How does Claude Code end its own shell command when it is asked to stop in three ways?
import { spawn, spawnSync } from "node:child_process"
import { mkdirSync } from "node:fs"
import { join } from "node:path"
const home = process.env.SOAK_HOME!, port = 8472
mkdirSync(join(home, "home"), { recursive: true }); mkdirSync(join(home, "project"), { recursive: true })
const model = spawn("bun", ["--no-env-file", join(import.meta.dir, "model.ts")], { env: { ...process.env, MODEL_PORT: String(port), MODEL_LOG: join(home, "model.jsonl") }, stdio: "ignore" })
await Bun.sleep(700)
const alive = (s: string) => spawnSync("ps", ["-axww", "-o", "pid=,args="], { encoding: "utf8" }).stdout.split("\n").filter((l) => new RegExp(`sleep ${s}\\b`).test(l)).map((l) => Number(l.trim().split(" ")[0]))
let n = 48_800
for (const way of ["SIGTERM to its group", "stdin closed", "stdin closed, SIGTERM 1s later", "SIGKILL"]) {
  const s = String(n++), child = spawn(process.env.CLAUDE!, ["-p", "--output-format", "stream-json", "--verbose", "--input-format", "stream-json", "--permission-mode", "bypassPermissions"], { cwd: join(home, "project"), detached: true, stdio: ["pipe", "ignore", "ignore"], env: { PATH: process.env.PATH!, HOME: join(home, "home"), ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`, ANTHROPIC_API_KEY: "sk-test", DISABLE_AUTOUPDATER: "1", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" } })
  let gone = 0; child.on("exit", () => { gone = Date.now() })
  child.stdin!.write(JSON.stringify({ type: "user", message: { role: "user", content: `@run sleep ${s}` } }) + "\n")
  for (let i = 0; i < 60 && !alive(s).length; i++) await Bun.sleep(500)
  const started = alive(s).length > 0; await Bun.sleep(1_500); const at = Date.now()
  if (way.startsWith("stdin")) child.stdin!.end()
  if (way.includes("later")) await Bun.sleep(1_000)
  if (way.includes("SIGTERM")) process.kill(-child.pid!, "SIGTERM")
  if (way === "SIGKILL") process.kill(-child.pid!, "SIGKILL")
  let ended = 0; for (let i = 0; i < 40 && !(gone && ended); i++) { await Bun.sleep(200); if (!ended && !alive(s).length) ended = Date.now() }
  console.log(`${way}: command started ${started}; Claude gone ${gone ? `${gone - at} ms` : "never"}; command gone ${ended ? `${ended - at} ms` : "never"}`)
  for (const p of alive(s)) process.kill(p, "SIGKILL"); if (!gone) process.kill(-child.pid!, "SIGKILL")
}
model.kill(); process.exit(0)
