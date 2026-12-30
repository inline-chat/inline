// Stands between the bridge and the real Claude Code or Codex: between.ts <claude|codex> <program> <folder> [arguments…]
// Passes everything on, except while the folder has a file "no-list" (the models can't be read) or "no-mode"
// (a permission mode is refused). Every mode change it sees is noted in <folder>/modes.jsonl.
import { spawn } from "node:child_process"
import { appendFileSync, existsSync } from "node:fs"
import { join } from "node:path"
const [kind, program, dir, ...args] = process.argv.slice(2) as string[]
const off = (name: string) => existsSync(join(dir!, name))
if (kind === "claude" && args.includes("--version") && off("no-list")) { console.error("soak: not now"); process.exit(1) }
const child = spawn(program!, args, { stdio: ["pipe", "pipe", "inherit"] })
for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.on(signal, () => child.kill(signal))
child.on("error", (e) => { console.error(String(e)); process.exit(127) })
child.on("close", (code, signal) => process.exit(code ?? (signal ? 1 : 0)))
child.stdout.on("data", (d) => process.stdout.write(d))
child.stdin.on("error", () => {})
const note = (what: object) => appendFileSync(join(dir!, "modes.jsonl"), JSON.stringify({ at: new Date().toISOString(), kind, ...what }) + "\n")
/** The answer this gives itself, or nothing: the program gets the line. */
const own = (line: string): object | undefined => {
  let v: any; try { v = JSON.parse(line) } catch { return }
  if (kind === "claude" && v.type === "control_request" && v.request?.subtype === "set_permission_mode") {
    note({ mode: v.request.mode, refused: off("no-mode") })
    if (off("no-mode")) return { type: "control_response", response: { subtype: "error", request_id: v.request_id, error: "soak: not now" } }
  }
  if (kind === "codex" && v.method === "thread/settings/update") {
    const refused = off("no-mode") && v.params.permissions !== undefined; note({ mode: v.params.permissions, reviewer: v.params.approvalsReviewer, model: v.params.model, refused })
    if (refused) return { id: v.id, error: { code: -32000, message: "soak: not now" } }
  }
  if (kind === "codex" && v.method === "model/list" && off("no-list")) return { id: v.id, error: { code: -32000, message: "soak: not now" } }
}
let rest = Buffer.alloc(0)
process.stdin.on("data", (d: Buffer) => {
  rest = Buffer.concat([rest, d])
  for (let end = rest.indexOf(10); end >= 0; end = rest.indexOf(10)) {
    const line = rest.subarray(0, end + 1); rest = rest.subarray(end + 1); const answer = own(line.toString("utf8"))
    if (answer) process.stdout.write(JSON.stringify(answer) + "\n"); else child.stdin.write(line)
  }
})
process.stdin.on("end", () => { if (rest.length) child.stdin.write(rest); child.stdin.end() })
