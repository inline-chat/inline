// How long does stopping the bridge take when Inline doesn't answer? launchd ends a service by force after a while; the bridge has to be done well before.
// Each case with seven commands running in Claude and Codex, and with nothing running.
import { spawnSync } from "node:child_process"
import { join } from "node:path"
import { check, expect, finish, say } from "./check.ts"
import { down, repo, until, up } from "./stack.ts"
import { Actor, Computer, signIn } from "./people.ts"
import { Talk } from "./talk.ts"
const { Method } = await import(join(repo, "packages/protocol/src/core.ts"))
await up()
const account = await signIn("owner-v@example.test"), owner = await Actor.connect(account.token, account.userId), pc = await Computer.create("v"), bots: Record<string, number> = {}
let n = 50_000 + Math.floor(Math.random() * 9000)
const table = () => spawnSync("ps", ["-axww", "-o", "pid=,ppid=,args="], { encoding: "utf8", maxBuffer: 1 << 26 }).stdout.split("\n").map((l) => l.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/)).filter(Boolean).map((m) => ({ pid: Number(m![1]), ppid: Number(m![2]), args: m![3]! }))
const bridge = () => table().find((p) => p.args.includes(pc.root) && / bridge run /.test(p.args))?.pid
const commands = (s: number[]) => table().filter((p) => s.some((x) => new RegExp(`(^|/|\\s)sleep ${x}$`).test(p.args)))
const children = () => { const b = bridge(); if (!b) return [] as number[]; const all = table(), out: number[] = []; for (let from = [b]; from.length;) { const next = all.filter((p) => from.includes(p.ppid)); out.push(...next.filter((p) => /stream-json/.test(p.args)).map((p) => p.pid)); from = next.map((p) => p.pid) } return out }
const thread = async (kind: string) => { const bot = bots[kind]!, made: any = await owner.client.invokeUncheckedRaw(Method.CREATE_CHAT, { oneofKind: "createChat", createChat: { title: `v ${n++}`, isPublic: false, participants: [{ userId: BigInt(owner.userId) }, { userId: BigInt(bot) }], agentContext: { botUserId: BigInt(bot), skills: [] } } }); return new Talk(owner, { chatId: Number(made.createChat.chat.id) }, bot) }
await check("sign in and set up both", async () => { await Bun.sleep(61_000); await pc.login(account.email); for (const kind of ["claude", "codex"]) { const r = await pc.run(["setup", kind, "--folder", join(pc.root, "project"), "--json"], { timeout: 150_000 * Number(process.env.SOAK_PATIENCE ?? 1) }); expect(r.code === 0, r.err || r.out) } for (const b of (await pc.json(["bots", "list"])).bots) bots[/claude/i.test(b.username ?? b.name) ? "claude" : "codex"] = b.id; return (await pc.run(["--version"])).out.trim() })
const busy = async () => { const talks = [...await Promise.all([1, 2, 3, 4, 5].map(() => thread("claude"))), ...await Promise.all([1, 2].map(() => thread("codex")))], s: number[] = []; for (const t of talks) { const x = n++; s.push(x); await t.say(`@run sleep ${x}`) } await until("all seven commands", () => new Set(commands(s).map((c) => c.args.match(/(\d+)$/)![1])).size === s.length, 90_000); await Bun.sleep(1_500); return { talks, s } }
const tries = Number(process.env.SOAK_ROUNDS ?? 2)
// SOAK_HUNG=1: the agents hang too, so only a forced end gets rid of them.
const hung = process.env.SOAK_HUNG === "1", under = (root: number) => { const all = table(), out: number[] = []; for (let from = [root]; from.length;) { from = all.filter((p) => from.includes(p.ppid)).map((p) => p.pid); out.push(...from) } return out }
for (const mode of hung ? ["up", "freeze"] as const : ["up", "refuse", "freeze"] as const) for (const work of hung ? [true] : [false, true]) await check(`stop with the connection ${{ up: "as usual", refuse: "gone", freeze: "silent" }[mode]}, ${work ? "seven commands running" : "nothing running"}`, async () => {
  const said: string[] = []
  for (let i = 0; i < tries; i++) {
    const s = work ? (await busy()).s : [], old = bridge()!; pc.network.mode = mode; if (mode === "refuse") pc.network.cut()
    const frozen = hung ? under(old) : []; for (const p of frozen) process.kill(p, "SIGSTOP"); await Bun.sleep(300); const at = Date.now(), ran = pc.run(["bridge", "stop"], { timeout: 120_000 })
    let gone = 0; while (!gone && Date.now() - at < 60_000) { try { process.kill(old, 0); await Bun.sleep(25) } catch { gone = Date.now() - at } }
    await ran; const whole = Date.now() - at; await Bun.sleep(1_500); const there = table().filter((p) => frozen.includes(p.pid)).map((p) => p.args.split(pc.root).join("~").slice(0, 110)); let still = 0; for (const p of frozen) try { process.kill(p, "SIGKILL"); still++ } catch {} if (hung) say(`   ${frozen.length} processes frozen, ${still} of them were still there:\n${[...new Set(there)].map((a) => `      ${there.filter((x) => x === a).length} × ${a}`).join("\n")}`); const left = commands(s); for (const c of left) process.kill(c.pid, "SIGKILL")
    pc.network.mode = "up"; said.push(`bridge gone after ${gone ? `${gone} ms` : "MORE THAN A MINUTE"}, the command took ${whole} ms, ${left.length} commands left`); say("  ", said.at(-1)!)
    expect((await pc.run(["bridge", "start"], { timeout: 60_000 })).code === 0, "start failed"); await until("the bridge", () => bridge(), 30_000); await Bun.sleep(6_000)
  }
  return said.join("; ")
}, 8 * 60_000)
await pc.off(); const bad = finish(); await down(); process.exit(bad ? 1 : 0)
