// Many new threads at the same moment: how many frames a second and open calls does the bridge reach, does the server close or refuse, and is every thread complete afterwards?
// Needs a server copy with src/soakCount.ts (grok-stand-in-build.sh's neighbour open-calls.patch). SOAK_SERVER_OPEN_CALLS lowers the server's limit on open calls on purpose.
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { check, expect, finish, say } from "./check.ts"
import { down, home, query, repo, until, up } from "./stack.ts"
import { Actor, Computer, signIn } from "./people.ts"
import { Talk } from "./talk.ts"
const { Method } = await import(join(repo, "packages/protocol/src/core.ts")), counts = process.env.SOAK_SERVER_COUNT!
const plan = (process.env.SOAK_PLAN ?? "8x8,16x4").split(",").map((p) => p.split("x").map(Number) as [number, number]), kind = process.env.SOAK_KIND ?? "text"
await up()
const account = await signIn("owner-p@example.test"), owner = await Actor.connect(account.token, account.userId), pc = await Computer.create("p"); let bot = 0
type Event = { t: number; c: string; k: "frame" | "ack" | "closed" | "call" | "refused"; bot?: boolean; method?: string; open?: number; pending?: number; limit?: string; frames?: number; acks?: number }
const events = (): Event[] => existsSync(counts) ? readFileSync(counts, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []
/** The most in any one second, wherever that second starts. */
const peak = (at: number[]) => { let best = 0; for (let a = 0, b = 0; b < at.length; b++) { while (at[b]! - at[a]! >= 1000) a++; best = Math.max(best, b - a + 1) } return best }
const logs = () => { const a = join(pc.root, "data/bridge/accounts"); const f = join(a, readdirSync(a)[0]!, "logs/bridge.error.log"); return existsSync(f) ? readFileSync(f, "utf8").split("\n") : [] }
const counted = (from: number, logFrom: number) => {
  const all = events().filter((e) => e.t >= from), bots = new Set(all.filter((e) => e.bot).map((e) => e.c)), mine = all.filter((e) => bots.has(e.c)), of = (k: string) => mine.filter((e) => e.k === k), by: Record<string, number> = {}, refused: Record<string, number> = {}
  const calls = of("call"), top = calls.reduce((m, e) => Math.max(m, e.open!), 0), most = calls.filter((e) => e.open === top)[0]
  if (most) for (const e of calls.filter((e) => e.c === most.c && e.t > most.t - 1000 && e.t <= most.t)) by[e.method!] = (by[e.method!] ?? 0) + 1
  for (const e of of("refused")) refused[e.method!] = (refused[e.method!] ?? 0) + 1
  const each = [...bots].map((c) => mine.filter((e) => e.c === c)), max = (k: string[]) => Math.max(0, ...each.map((l) => peak(l.filter((e) => k.includes(e.k)).map((e) => e.t))))
  const bad = logs().slice(logFrom).filter((l) => /rate.?limit|429|retry|dropped|failed|error/i.test(l))
  return { text: `frames in one second ${max(["frame"])} (with acknowledgements ${max(["frame", "ack"])}), open calls ${top}, waiting frames ${Math.max(0, ...of("frame").map((e) => e.pending!))}, calls ${calls.length}, refused ${of("refused").length}${of("refused").length ? " " + JSON.stringify(refused) : ""}, closed ${of("closed").length}${of("closed").map((e) => ` (${e.limit}: ${e.frames} frames, ${e.acks} acknowledgements)`).join("")}, connections ${bots.size}`, busiest: JSON.stringify(Object.fromEntries(Object.entries(by).sort((a, b) => b[1] - a[1]).slice(0, 8))), bad }
}
await check("sign in and set up", async () => {
  await Bun.sleep(61_000); await pc.login(account.email); const r = await pc.run(["setup", "claude", "--folder", join(pc.root, "project"), "--json"], { timeout: 150_000 }); expect(r.code === 0, (r.err || r.out).slice(0, 600))
  const b = (await pc.json(["bots", "list"])).bots.find((b: any) => /claude/i.test(b.username)); expect(b, "no bot"); bot = b.id; return (await pc.run(["--version"])).out.trim()
})
const prompt = (w: string) => kind === "slow" ? `@slow 40\n${w}` : kind === "run" ? `@run echo ${w}` : `@text ${w}`
const done = (w: string) => kind === "slow" ? /\bw40\b/ : new RegExp(w)
let r = 0, open = 0, wrong = 0
for (const [many, rounds] of plan) await check(`${rounds} times ${many} new threads at once`, async () => {
  let late = 0, bad = 0
  for (let i = 0; i < rounds; i++, r++) {
    expect((await pc.run(["bridge", "stop"], { timeout: 60_000 })).code === 0, "stop"); expect((await pc.run(["bridge", "start"], { timeout: 60_000 })).code === 0, "start"); await Bun.sleep(1_500)
    const at = Date.now(), logAt = logs().length
    const talks = await Promise.all(Array.from({ length: many }, async (_, k) => {
      const made: any = await owner.client.invokeUncheckedRaw(Method.CREATE_CHAT, { oneofKind: "createChat", createChat: { title: `p ${r}-${k}`, isPublic: false, participants: [{ userId: BigInt(owner.userId) }, { userId: BigInt(bot) }], agentContext: { botUserId: BigInt(bot), skills: [] } } })
      const t = new Talk(owner, { chatId: Number(made.createChat.chat.id) }, bot), word = `p${r}x${k}q`; return { t, word, id: await t.say(prompt(word)) }
    }))
    const took = await Promise.all(talks.map(async ({ t, word, id }) => { try { await t.answer(id, done(word), 60_000, 0); return Math.round((Date.now() - at) / 100) / 10 } catch { return -1 } }))
    await Bun.sleep(4_000)
    const shapes: Record<string, number> = {}
    for (const [k, { t, word, id }] of talks.entries()) {
      const all = await t.answers(id), hits = all.filter((m) => done(word).test(m.text)).length, shape = `${all.length} message${all.length === 1 ? "" : "s"}, ${hits} with the answer`; shapes[shape] = (shapes[shape] ?? 0) + 1
      if (took[k]! < 0) late++; if (hits !== 1) { bad++; say(`   <<<< ${word}: ${shape}: ${JSON.stringify(all.map((m) => m.text.slice(0, 140)))}`) }
    }
    const n = counted(at - 1_000, logAt); say(`  round ${r}, ${many} at once: slowest ${Math.max(...took)} s${took.includes(-1) ? `, ${took.filter((x) => x < 0).length} not within a minute` : ""}; ${JSON.stringify(shapes)}`); say(`     ${n.text}`); if (i === 0) say(`     calls in the second of the most open ones: ${n.busiest}`)
    const seen = new Map<string, number>(); for (const l of n.bad) { const key = l.replace(/^\S+\s*/, "").replace(/\d+/g, "#").slice(0, 170); seen.set(key, (seen.get(key) ?? 0) + 1) } for (const [l, c] of [...seen].slice(0, 6)) say(`     log ${c}x ${l}`)
  }
  open += late; wrong += bad; expect(!late && !bad, `${late} not answered within a minute, ${bad} threads without exactly one answer`)
}, 60 * 60_000)
// Whatever the bridge still shows as unfinished a while later.
await check("nothing is left unfinished", async () => { await Bun.sleep(20_000); const s = await pc.run(["bridge", "status", "--json"], { timeout: 60_000 }); const j = JSON.parse(s.out || "{}"); const left = JSON.stringify(j).match(/"(pending|queued|unsent|active_turns?|running)[a-z_]*":\s*[1-9]\d*/g); return left ? `status says ${left.join(" ")}` : "status shows nothing open" })
await pc.off(); const failed = finish(); await down(); process.exit(failed ? 1 : 0)
