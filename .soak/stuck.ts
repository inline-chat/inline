// A bridge on the old alpha that is really stuck: does updating bring it back, and are the waiting messages answered once?
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { spawn, spawnSync } from "node:child_process"
import { cpus } from "node:os"
import { join } from "node:path"
import { check, expect, finish, say } from "./check.ts"
import { down, up } from "./stack.ts"
import { Actor, Computer, signIn } from "./people.ts"
import { Talk } from "./talk.ts"
await up()
const tries = Number(process.env.SOAK_ROUNDS ?? 80), account = await signIn("owner-k@example.test"), owner = await Actor.connect(account.token, account.userId), pc = await Computer.create("k")
let claude!: Talk, codex!: Talk, old = ""
const pid = () => spawnSync("ps", ["-axww", "-o", "pid=,args="], { encoding: "utf8", maxBuffer: 1 << 26 }).stdout.split("\n").filter((l) => l.includes(pc.root) && / bridge run /.test(l)).map((l) => Number(l.trim().split(" ")[0]))
const activation = () => { const d = join(pc.root, "data/bridge/accounts"); return JSON.parse(readFileSync(join(d, readdirSync(d)[0]!, "activation.json"), "utf8")) }
const logs = () => { const d = join(pc.root, "data/bridge/accounts"), f = join(d, readdirSync(d)[0]!, "logs/bridge.error.log"); return existsSync(f) ? readFileSync(f, "utf8") : spawnSync("journalctl", ["--user", "--no-pager", "-o", "cat", "--since", "-15min"], { maxBuffer: 1 << 28 }).stdout.toString() }
await check("sign in and set up both on the old alpha", async () => {
  old = (await pc.run(["--version"])).out.trim(); await Bun.sleep(61_000); await pc.login(account.email); const reg = await pc.run(["update", "config", "--channel", "alpha", "--register", "--json"]); expect(reg.code === 0, reg.err)
  for (const k of ["claude", "codex"]) { const r = await pc.run(["setup", k, "--folder", join(pc.root, "project"), "--json"], { timeout: 180_000 }); expect(r.code === 0, `${k}: ${r.err || r.out}`) }
  for (const b of (await pc.json(["bots", "list"])).bots) { const t = new Talk(owner, { userId: b.id }, b.id); if (/claude/i.test(JSON.stringify(b))) claude = t; else codex = t }
  for (const t of [claude, codex]) { const id = await t.say("@text ready"); await t.answer(id, /ready/, 60_000) } return old
})
const waiting: { t: Talk; id: number; word: string }[] = []
// It takes a busy computer: 2 of 20 restarts at a load of 25 to 40, none of 80 on an idle one.
// SOAK_FREEZE=1 doesn't wait for chance: it freezes the bridge, which then answers nobody, doesn't end when asked to and keeps the account's lock, as the stuck one did.
const freeze = process.env.SOAK_FREEZE === "1", busy = Array.from({ length: freeze ? 0 : Number(process.env.SOAK_BUSY ?? 3 * cpus().length) }, () => spawn("sh", ["-c", "while :; do :; done"], { stdio: "ignore" })), rest = () => { for (const b of busy.splice(0)) b.kill("SIGKILL") }
await check("a restart leaves it stuck", async () => {
  if (freeze) {
    const all = pid(); expect(all.length, "no bridge"); for (const p of all) process.kill(p, "SIGSTOP"); await Bun.sleep(500)
    for (const [k, t] of [codex, claude].entries()) { const word = `f${k}${Math.random().toString(36).slice(2, 6)}`; waiting.push({ t, word, id: await t.say(`@text ${word}`) }) }
    await Bun.sleep(20_000); for (const w of waiting) expect(!(await w.t.answers(w.id)).length, "still answers")
    if (process.env.SOAK_RESTART_FIRST === "1") { const at = Date.now(), r = await pc.run(["bridge", "restart"], { timeout: 180_000 }); say(`  a restart ended ${r.code} after ${Date.now() - at} ms; frozen before ${all}, now ${pid()}`) }
    return `froze ${all}`
  }
  for (let i = 0; i < tries; i++) {
    await claude.say(`@slow 900\nk${i}`); await Bun.sleep(2_000); expect((await pc.run(["bridge", "restart"], { timeout: 120_000 })).code === 0, "restart"); await Bun.sleep(1_000)
    const asked = await Promise.all([codex, claude].map(async (t, k) => { const word = `k${i}x${k}${Math.random().toString(36).slice(2, 6)}`; return { t, word, id: await t.say(`@text ${word}`) } }))
    const none = (await Promise.all(asked.map(async (a) => { try { await a.t.answer(a.id, new RegExp(a.word), 30_000, 0); return null } catch { return a } }))).filter(Boolean) as typeof asked
    if (none.length === 2 && /did not answer in time/.test(logs().slice(-20_000))) { waiting.push(...none); say(`  stuck after restart ${i + 1}, bridge ${pid()}`); return `after ${i + 1} restarts` }
    for (const a of none) say(`  restart ${i + 1}: no answer to ${a.word} within 30s, but not stuck`)
  }
  throw new Error(`not stuck in ${tries} restarts`)
}, 90 * 60_000)
rest()
const was = pid()
await check("updating brings it back", async () => {
  expect(waiting.length, "nothing was stuck"); const at = Date.now(), r = await pc.run(["update", "--channel", "alpha", "--json"], { timeout: 300_000 }); say(`  update ended ${r.code} after ${Math.round((Date.now() - at) / 1000)}s: ${(r.out || r.err).replace(/\s+/g, " ").slice(0, 400)}`)
  const now = (await pc.run(["--version"])).out.trim(); let moved = 0; for (; Date.now() - at < 15 * 60_000; await Bun.sleep(3_000)) { const a = activation(); if (now.endsWith(a.current?.version) && a.phase === "committed") { moved = Date.now(); break } }
  say(`  bridge processes before ${was}, now ${pid()}; ${JSON.stringify(activation()).slice(0, 500)}`); expect(moved, "the bridge never moved to the new version"); expect(now !== old, "same version"); return `${old} → ${now}; the bridge moved after ${Math.round((moved - at) / 1000)}s`
}, 20 * 60_000)
await check("what waited is answered once", async () => { const seen: string[] = []; for (const { t, id, word } of waiting) { await t.answer(id, new RegExp(word), 90_000).catch(() => {}); const a = await t.answers(id); seen.push(`${word} ${a.filter((m) => m.text.includes(word)).length}x ${JSON.stringify(a.map((m) => m.text.slice(0, 80)))}`) } expect(seen.every((s) => / 1x /.test(s)), seen.join(" | ")); return seen.join(" | ").slice(0, 400) }, 5 * 60_000)
await check("both answer new messages", async () => { for (const t of [claude, codex]) { const id = await t.say("@text again"); await t.answer(id, /again/, 60_000) } })
await pc.off(); const bad = finish(); await down(); process.exit(bad ? 1 : 0)
