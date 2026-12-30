// Several agents at work while the bridge stops or restarts: are their commands ended, and how long does it take? And does a normal end of a session stay quick?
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
for (const how of ["stop", "restart"]) await check(`bridge ${how} with seven commands running`, async () => {
  const { talks, s } = await busy(), old = bridge()!, at = Date.now(), ran = pc.run(["bridge", how], { timeout: 120_000 })
  let gone = 0; while (!gone && Date.now() - at < 60_000) { try { process.kill(old, 0); await Bun.sleep(25) } catch { gone = Date.now() - at } }
  const command = await ran, whole = Date.now() - at; await Bun.sleep(1_500); const left = commands(s); for (const c of left) process.kill(c.pid, "SIGKILL")
  if (how === "stop") expect((await pc.run(["bridge", "start"], { timeout: 60_000 })).code === 0, "start failed")
  await until("the bridge", () => bridge(), 30_000); await Bun.sleep(3_000)
  const word = `after${how}`, id = await talks[0]!.say(`@text ${word}`); const a = await talks[0]!.answer(id, new RegExp(word), 60_000); expect(a.filter((m) => m.text.includes(word)).length === 1, "answered more than once")
  const text = `old bridge gone after ${gone} ms, the command took ${whole} ms, ${left.length} commands left`; expect(command.code === 0, command.err || command.out); expect(!left.length, text); return text
}, 5 * 60_000)
await check("a session's normal end", async () => { const took: number[] = []; for (let i = 0; i < 8; i++) { const before = new Set(children()), t = await thread("claude"), id = await t.say("@text here"); await t.answer(id, /here/, 60_000); const mine = children().filter((p) => !before.has(p)); expect(mine.length, "no Claude process"); const at = Date.now(); await t.say("/release"); while (mine.some((p) => { try { process.kill(p, 0); return true } catch { return false } })) { if (Date.now() - at > 30_000) throw new Error("still there after 30 s"); await Bun.sleep(20) } took.push(Date.now() - at) } took.sort((a, b) => a - b); return `ms from /release to its process gone: ${took.join(" ")}` }, 6 * 60_000)
await pc.off(); const bad = finish(); await down(); process.exit(bad ? 1 : 0)
