// One computer, Claude and Codex, hours of ordinary use with bad moments; watches the bridge's memory, files and time.
import { appendFileSync, readdirSync, readFileSync, statSync } from "node:fs"
import { spawnSync } from "node:child_process"
import { join } from "node:path"
import { check, expect, finish, say } from "./check.ts"
import { down, home, startServer, stopServer, up } from "./stack.ts"
import { Actor, Computer, signIn } from "./people.ts"
import { Talk, type Said } from "./talk.ts"
await up()
const hours = Number(process.env.SOAK_HOURS || 5.3), end = Date.now() + hours * 3600_000
const account = await signIn("owner-n@example.test"), owner = await Actor.connect(account.token, account.userId), pc = await Computer.create("n")
const mark = () => Math.random().toString(36).slice(2, 8).toUpperCase(), count = (a: { text: string }[], t: string) => a.reduce((n, m) => n + m.text.split(t).length - 1, 0)
const talks: Talk[] = []
await check("sign in and set up both agents", async () => {
  await Bun.sleep(61_000); await pc.login(account.email)
  for (const k of ["claude", "codex"]) { const r = await pc.run(["setup", k, "--folder", join(pc.root, "project"), "--json"], { timeout: 180_000 }); expect(r.code === 0, `${k}: ${r.err || r.out}`) }
  for (const b of (await pc.json(["bots", "list"])).bots) talks.push(new Talk(owner, { userId: b.id }, b.id)); expect(talks.length === 2, `${talks.length} bots`)
})
const table = () => spawnSync("ps", ["-axww", "-o", "pid=,ppid=,rss=,time=,args="], { encoding: "utf8" }).stdout.split("\n").map((l) => l.trim().split(/\s+/)).filter((l) => l.length > 4).map(([p, pp, r, t, ...a]) => ({ pid: +p!, ppid: +pp!, mb: +r! / 1024, time: t!, args: a.join(" ") }))
const files = (pid: number) => { try { return readdirSync(`/proc/${pid}/fd`).length } catch { return spawnSync("lsof", ["-nP", "-p", String(pid)], { encoding: "utf8" }).stdout.split("\n").length - 2 } }
const size = (d: string): number => { try { return readdirSync(d, { withFileTypes: true }).reduce((n, f) => n + (f.isDirectory() ? size(join(d, f.name)) : statSync(join(d, f.name)).size), 0) } catch { return 0 } }
const sample = () => {
  const all = table(), bridge = all.find((p) => p.args.includes(pc.root) && / bridge run /.test(p.args)), sup = all.find((p) => p.args.includes(pc.root) && / bridge supervise /.test(p.args)); if (!bridge) return void appendFileSync(join(home, "samples.jsonl"), JSON.stringify({ at: Date.now(), gone: true }) + "\n")
  const kids: typeof all = []; for (let from = [bridge.pid]; from.length;) { const next = all.filter((p) => from.includes(p.ppid)); kids.push(...next); from = next.map((p) => p.pid) }
  const status = (() => { try { return readFileSync(`/proc/${bridge.pid}/status`, "utf8") } catch { return "" } })()
  appendFileSync(join(home, "samples.jsonl"), JSON.stringify({ at: Date.now(), pid: bridge.pid, mb: Math.round(bridge.mb * 10) / 10, cpu: bridge.time, fds: files(bridge.pid), threads: Number(status.match(/Threads:\s+(\d+)/)?.[1]), supMb: sup && Math.round(sup.mb * 10) / 10, supFds: sup && files(sup.pid), kids: kids.length, kidsMb: Math.round(kids.reduce((n, k) => n + k.mb, 0)), disk: Math.round(size(join(pc.root, "data/bridge")) / 1024), open: pc.network.open(), opened: pc.network.opened }) + "\n")
}
sample(); setInterval(sample, 30_000)
const pick = <T>(a: T[]) => a[Math.floor(Math.random() * a.length)]!
let leftovers = 0
const tally: Record<string, { ok: number; bad: number }> = {}
const one = async (t: Talk, ms = 90_000) => { const m = mark(), id = await t.say(`@text fine ${m}`), a = await t.answer(id, new RegExp(m), ms); expect(count(a, m) === 1, `answered ${count(a, m)} times`) }
const whole = async (t: Talk, id: number, n: number, ms = 150_000) => { let a = await t.answer(id, new RegExp(`w${n}\\b`), ms)
  if (a.length > 1 && /^Working/.test(a[0]!.text)) { leftovers++; a = a.slice(1) } // found 2026-12-23: an answer finished offline leaves its first half
 expect(count(a, `w${n}`) === 1 && count(a, "w1 ") === 1, `w1 ${count(a, "w1 ")}×, w${n} ${count(a, `w${n}`)}×`) }
const moves: [number, string, (t: Talk) => Promise<void>][] = [
  [10, "plain", (t) => one(t)], [4, "slow answer", async (t) => { const id = await t.say(`@slow 60\n${mark()}`); await whole(t, id, 60) }], [2, "long answer", async (t) => { const id = await t.say(`@big ${1 + Math.floor(Math.random() * 20)}\n${mark()}`); await t.answer(id, /item 7 /, 90_000) }],
  [3, "stop", async (t) => { const id = await t.say(`@slow 200\n${mark()}`); await Bun.sleep(1000 + Math.random() * 6000); await t.say("/stop"); await Bun.sleep(12_000); const a = await t.answers(id); await Bun.sleep(3000); expect(JSON.stringify(a) === JSON.stringify((await t.answers(id)).slice(0, a.length)), "kept writing"); await one(t) }],
  [3, "approval", async (t) => { const id = await t.say(`@run echo ${mark()}`), hit = (x: Said) => x.buttons.length > 0; const a = await t.answer(id, (x) => hit(x) || /RAN/.test(x.text), 60_000); const card = a.findLast(hit); if (card && !count(a, "RAN")) { await t.press(card, /allow|approve|yes|run/i); await t.answer(id, /RAN/, 60_000) } }],
  [2, "both at once", async () => { await Promise.all(talks.map((x) => one(x))) }], [2, "message during work", async (t) => { const id = await t.say(`@slow 40\n${mark()}`); await Bun.sleep(1500); await one(t, 120_000); void id }],
  [2, "connection drops", async (t) => { const id = await t.say(`@slow 60\n${mark()}`); await Bun.sleep(Math.random() * 5000); pc.network.cut(); await whole(t, id, 60) }],
  [1, "connection gone a while", async (t) => { const id = await t.say(`@slow 60\n${mark()}`); await Bun.sleep(3000); pc.network.mode = "refuse"; pc.network.cut(); await Bun.sleep(5000 + Math.random() * 60_000); pc.network.mode = "up"; await whole(t, id, 60, 240_000) }],
  [1, "laptop asleep", async (t) => { pc.network.mode = "freeze"; await Bun.sleep(20_000 + Math.random() * 100_000); pc.network.mode = "up"; pc.network.cut(); await one(t, 240_000) }],
  [1, "model error", async (t) => { const id = await t.say(`@fail ${pick([500, 429, 529])}\n${mark()}`); await t.answer(id, (x) => x.text.length > 3, 120_000); await one(t) }],
  [0.3, "bridge restart", async (t) => { const r = await pc.run(["bridge", "restart"], { timeout: 120_000 }); expect(r.code === 0, r.err); await one(t, 120_000) }], [0.3, "server restart", async (t) => { await stopServer(); await Bun.sleep(3000); await startServer(); await one(t, 240_000) }],
  [1, "new conversation", async (t) => { await t.say("/new"); await Bun.sleep(4000); await one(t) }],
]
const weight = moves.reduce((n, m) => n + m[0], 0)
let quiet = false
while (Date.now() < end) {
  // Every third hour nobody writes, to see what an idle bridge costs.
  const hour = Math.floor((Date.now() - (end - hours * 3600_000)) / 3600_000); if (hour % 3 === 2 && hours > 3) { if (!quiet) say("quiet hour"); quiet = true; await Bun.sleep(30_000); continue } quiet = false
  let at = Math.random() * weight; const [, name, run] = moves.find((m) => (at -= m[0]) <= 0) ?? moves[0]!, t = pick(talks), k = (tally[name] ??= { ok: 0, bad: 0 }), started = Date.now()
  try { await run(t); k.ok++ } catch (e: any) { k.bad++; pc.network.mode = "up"; say("FAIL", name, t === talks[0] ? "first" : "second", `${Math.round((Date.now() - started) / 1000)}s`, String(e.message).slice(0, 700)); appendFileSync(join(home, "failures.jsonl"), JSON.stringify({ at: new Date().toISOString(), name, bot: t.bot, error: String(e.message), last: (await t.read(8).catch(() => [])).map((m: any) => [m.id, m.from, m.text.slice(0, 200)]) }) + "\n") }
  await Bun.sleep(Math.random() * 15_000)
}
sample(); const rows = readFileSync(join(home, "samples.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l)).filter((r) => !r.gone), say2 = (r: any) => `${r.mb} MB, ${r.fds} files, ${r.threads} threads, ${r.kids} children ${r.kidsMb} MB, cpu ${r.cpu}, disk ${r.disk} KB, connections ${r.open}/${r.opened}`
for (let i = 0; i < 12; i++) { const r = rows[Math.floor((rows.length - 1) * i / 11)]; say(new Date(r.at).toISOString().slice(11, 16), `pid ${r.pid}`, say2(r)) }
say(JSON.stringify(tally), `half answers left behind: ${leftovers}`); await check("the night", async () => { const b = Object.entries(tally).filter(([, v]) => v.bad); expect(!b.length, JSON.stringify(b)); return `${Object.values(tally).reduce((n, v) => n + v.ok, 0)} things done` })
await pc.off(); finish(); await down(); process.exit(0)
