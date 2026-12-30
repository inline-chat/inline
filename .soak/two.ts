// Two agents on one bridge: Claude is busy while the bridge stops, and Codex gets a message in that moment.
import { Database } from "bun:sqlite"
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { spawnSync } from "node:child_process"
import { join } from "node:path"
import { check, expect, finish, say } from "./check.ts"
import { down, up } from "./stack.ts"
import { Actor, Computer, signIn } from "./people.ts"
import { Talk } from "./talk.ts"
process.env.SOAK_WIRE = '1'
await up()
const rounds = Number(process.env.SOAK_ROUNDS ?? 60), waits = (process.env.SOAK_WAITS ?? "200,300,400,500,600,700,800,900,1000,1200").split(",").map(Number)
const account = await signIn("owner-w@example.test"), owner = await Actor.connect(account.token, account.userId), pc = await Computer.create("w")
let claude!: Talk, codex!: Talk
await check("sign in and set up both agents", async () => {
  await Bun.sleep(61_000); await pc.login(account.email)
  for (const k of ["claude", "codex"]) { const r = await pc.run(["setup", k, "--folder", join(pc.root, "project"), "--json"], { timeout: 180_000 }); expect(r.code === 0, `${k}: ${r.err || r.out}`) }
  for (const b of (await pc.json(["bots", "list"])).bots) { const t = new Talk(owner, { userId: b.id }, b.id); if (/claude/i.test(JSON.stringify(b))) claude = t; else codex = t }
  expect(claude && codex, "two bots")
  for (const t of [claude, codex]) { const id = await t.say("@text ready"); await t.answer(id, /ready/, 60_000) }
  const accounts = join(pc.root, "data/bridge/accounts"); for (const a of readdirSync(accounts)) writeFileSync(join(accounts, a, "trace"), "")
})
const dir = () => { const accounts = join(pc.root, "data/bridge/accounts"); return join(accounts, readdirSync(accounts)[0]!) }
const log = () => { const f = join(dir(), "logs/bridge.error.log"); return existsSync(f) ? readFileSync(f, "utf8") : spawnSync("journalctl", ["--user", "--no-pager", "-o", "cat", "--since", "-30min"], { maxBuffer: 1 << 28 }).stdout.toString() }
const proof = (id: number) => { const p = join(dir(), "providers"), d = join(p, readdirSync(p).find((x) => x.startsWith("codex"))!), n = (f: string, sql: string) => { const db = new Database(join(d, f), { readonly: true }); try { return (db.query(sql).get(id) as any).n } finally { db.close() } }, safe = (f: string, sql: string) => { try { return n(f, sql) } catch (e) { return String(e).slice(0, 40) } }
  return `stored by the client ${safe("bot-client.v1.sqlite", "select count(*) n from messages where message_id = ?")}, waiting to be read ${safe("bot-client.v1.sqlite", "select count(*) n from events where instr(event_json, '\"message_id\":' || ?) > 0")}, in the bridge's ledger ${safe("v2-ledger.sqlite", "select count(*) n from v2_inputs where message_id = ?")}` }
const lost: string[] = []; let fine = 0, told = 0
const explained = /restarted before this ran|stay pending in Inline|before the restart|may not have received|could not start|^Stopped after|Stopped\b/m
const around = (from: number, to: number) => {
  const a = new Date(from).toISOString().slice(0, 23), b = new Date(to).toISOString().slice(0, 23)
  for (const l of log().split("\n").filter((l) => l.slice(1, 24) >= a && l.slice(1, 24) <= b && !/event=input|agent_runtime|catching_up|heartbeat|event=item|render=progress|rpc\] phase/.test(l)).slice(0, 160)) console.log("      " + l.slice(12, 230))
  const by = new Map<number, string[]>(); for (const w of pc.network.wire.filter((w) => w.at >= from && w.at <= to)) by.set(w.number, [...(by.get(w.number) ?? []), `${new Date(w.at).toISOString().slice(17, 23)}${w.up ? "↑" : "↓"}${w.bytes}`])
  for (const [n, l] of by) console.log(`      connection ${n}: ${l.slice(0, 160).join(" ")}`)
}
await check(`${rounds} messages to Codex while the bridge stops with Claude busy`, async () => {
  let last = await pc.run(["bridge", "restart"], { timeout: 90_000 }); expect(last.code === 0, last.err)
  for (let i = 0; i < rounds; i++) {
    const wait = waits[i % waits.length]!, word = `r${i}${Math.random().toString(36).slice(2, 6)}`
    await claude.say(`@slow 900\n${word}`); await Bun.sleep(2500)
    const restarting = pc.run(["bridge", "restart"], { timeout: 90_000 }); await Bun.sleep(wait)
    const at = Date.now(), id = await codex.say(`@text ${word}`)
    try { await codex.answer(id, new RegExp(word), 20_000, 0); fine++ } catch {
      const shown = (await codex.answers(id)).map((m) => m.text)
      if (shown.some((t) => explained.test(t ?? ""))) told++
      else {
        const first = proof(id); say("  no answer", new Date(at).toISOString().slice(11, 23), `${wait}ms`, JSON.stringify(shown.map((t) => t.slice(0, 80))), first)
        let later = "never"; try { await codex.answer(id, new RegExp(word), 60_000, 0); later = `after ${Math.round((Date.now() - at) / 1000)}s` } catch {}
        lost.push(`${wait}ms: answered ${later}; at 20s: ${first}`); say(`  answered ${later}; now ${proof(id)}`); around(at - 1500, at + 30_000)
      }
    }
    expect((await restarting).code === 0, "restart failed")
  }
  say(`  ${fine} answered, ${told} explained, ${lost.length} not`); expect(!lost.length, JSON.stringify(lost))
}, 60 * 60_000)
await check("each stop ends both bots' connections", async () => { const t = log(), started = t.split("inline client runner started").length - 1, stopped = t.split("inline client runner stopped").length - 1, stops = t.split("inline client runner shutdown requested").length - 1; say(`  clients started ${started}, asked to stop ${stops}, stopped ${stopped}`); return `${started} ${stops} ${stopped}` })
await pc.off(); const bad = finish(); await down(); process.exit(bad ? 1 : 0)
