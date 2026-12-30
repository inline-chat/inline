// The computer pauses for a few seconds while people write a lot; the bridge then gets it all at once and confirms it all at once. Does the server close it, does it come back by itself, and is every message to the agent answered exactly once?
// SOAK_PILES=group:800,agent:800,agent:2000 (group: a group without the agent, so only the owner's connection; agent: with it, both). Private: never on a public branch.
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { spawnSync } from "node:child_process"
import { join } from "node:path"
import { check, expect, finish, say } from "./check.ts"
import { down, home, repo, up } from "./stack.ts"
import { Actor, Computer, signIn } from "./people.ts"
import { Talk } from "./talk.ts"
const { Method } = await import(join(repo, "packages/protocol/src/core.ts"))
await up()
// With a name their sign-up is finished. Without one the server never returns them, and the bridge asks for them again with every message (SOAK_UNNAMED=1).
const signed: any[] = []; for (const [mail, firstName] of [["owner-p", "Owen"], ["bea-p", "Bea"], ["cy-p", "Cy"], ["di-p", "Di"]] as const) signed.push(await signIn(`${mail}@example.test`, process.env.SOAK_UNNAMED ? {} : { firstName }))
const [owner, ...others] = await Promise.all(signed.map((a) => Actor.connect(a.token, a.userId))), pc = await Computer.create("p"); let bot = 0
const chat = async (title: string, who: number[], agent = false) => Number(((await owner!.client.invokeUncheckedRaw(Method.CREATE_CHAT, { oneofKind: "createChat", createChat: { title, isPublic: false, participants: who.map((id) => ({ userId: BigInt(id) })), ...(agent ? { agentContext: { botUserId: BigInt(bot), skills: [] } } : {}) } })) as any).createChat.chat.id)
const serverLog = () => readFileSync(join(home, "server.log"), "utf8")
const bridgeLog = () => { const a = join(pc.root, "data/bridge/accounts"), f = join(a, readdirSync(a)[0]!, "logs/bridge.error.log"); return existsSync(f) ? readFileSync(f, "utf8") : "" }
const bridge = () => { const l = spawnSync("ps", ["-axww", "-o", "pid=,args="], { encoding: "utf8" }).stdout.split("\n").find((l) => l.includes(pc.root) && / bridge run /.test(l)); return Number(l?.trim().split(/\s+/)[0]) }
const count = (a: { text: string }[], w: string) => a.reduce((n, m) => n + m.text.split(w).length - 1, 0)
await check("sign in and set up", async () => { await Bun.sleep(61_000); await pc.login(signed[0]!.email); const r = await pc.run(["setup", "claude", "--folder", join(pc.root, "project"), "--json"], { timeout: 180_000 }); expect(r.code === 0, r.err || r.out); bot = (await pc.json(["bots", "list"])).bots[0].id; return (await pc.run(["--version"])).out.trim() })
for (const [i, spec] of (process.env.SOAK_PILES ?? "group:800,agent:800,agent:2000").split(",").entries()) {
  const [kind, many] = [spec.split(":")[0]!, Number(spec.split(":")[1])]
  await check(`${many} messages pile up, ${kind === "agent" ? "in a group with the agent" : "in a group without it"}`, async () => {
    const people = [owner!, ...others].map((a) => a.userId), group = await chat(`pile ${i}`, kind === "agent" ? [...people, bot] : people), talks: Talk[] = []; for (let k = 0; k < 10; k++) talks.push(new Talk(owner!, { chatId: await chat(`own ${i} ${k}`, [owner!.userId, bot], true) }, bot))
    const word = (k: number, w: string) => `p${i}n${k}${w}x0q`, first = await Promise.all(talks.map((t, k) => t.say(`@text ${word(k, "b")}`))); await Promise.all(talks.map((t, k) => t.answer(first[k]!, new RegExp(word(k, "b")), 120_000))); await Bun.sleep(3_000)
    const pid = bridge(), opened = pc.network.opened, logAt = serverLog().length, bridgeAt = bridgeLog().length; expect(pid > 0, "no bridge")
    process.kill(pid, "SIGSTOP"); const at = Date.now(); let failed = 0; const sent: number[] = []
    try { let n = 0; const one = async (a: any) => { while (n < many) { const k = n++; const t = k % Math.floor(many / 10) === 5 ? Math.floor(k / Math.floor(many / 10)) : -1; if (t >= 0 && t < 10) sent[t] = await talks[t]!.say(`@text ${word(t, "d")}`); try { await a.client.sendMessage({ chatId: group, text: `pile ${i} ${k}`, parseMarkdown: false }) } catch { failed++ } } }; await Promise.all([owner!, ...others].flatMap((a) => Array.from({ length: 10 }, () => one(a)))) } finally { process.kill(pid, "SIGCONT") }
    const paused = Date.now() - at, wait = async (ids: number[], w: string) => (await Promise.all(talks.map(async (t, k) => { const from = Date.now(); try { await t.answer(ids[k]!, new RegExp(word(k, w)), 180_000, 0); return (Date.now() - from) / 1000 } catch { return -1 } }))).map((x) => x < 0 ? "NEVER" : x.toFixed(1)).join(" ")
    const took = await wait(sent, "d"), next = await Promise.all(talks.map((t, k) => t.say(`@text ${word(k, "a")}`))), took2 = await wait(next, "a")
    await Bun.sleep(20_000); const log = serverLog().slice(logAt).split("\n"), closes = log.flatMap((l, k) => /closed at a limit/.test(l) ? [log.slice(k + 1, k + 10).filter((x) => /limit:|userAgent|frames|acknowledgements|suppressed/.test(x)).map((x) => x.trim()).join(" ")] : [])
    say(`  paused ${(paused / 1000).toFixed(1)}s, ${failed} sends refused; closes at a limit (the log leaves repeats out): ${JSON.stringify(closes)}`)
    say(`  new connections ${pc.network.opened - opened}, open now ${pc.network.open()}, same bridge process: ${bridge() === pid}; seconds to the answers, written during the pause: ${took}; written after it: ${took2}`)
    const lines = bridgeLog().slice(bridgeAt).split("\n").filter(Boolean); say(`  bridge log: ${lines.length} lines`, JSON.stringify(lines.slice(0, 6).map((l) => l.slice(0, 200))))
    const bad: string[] = []; for (const [k, t] of talks.entries()) { const all = await t.answers(first[k]!); for (const w of ["d", "a"]) if (count(all, word(k, w)) !== 1) bad.push(`${word(k, w)} ${count(all, word(k, w))}×`) }
    expect(!bad.length, bad.join(", ")); return "20 of 20 answered once"
  }, 15 * 60_000)
}
await pc.off(); const bad = finish(); await down(); process.exit(bad ? 1 : 0)
