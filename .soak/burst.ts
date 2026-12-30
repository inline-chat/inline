// Several new threads at the same moment, right after the bridge starts: does each one get going? Every other round with a Claude that was never run before.
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { spawnSync } from "node:child_process"
import { join } from "node:path"
import { check, expect, finish, say } from "./check.ts"
import { down, repo, up } from "./stack.ts"
import { Actor, Computer, signIn } from "./people.ts"
import { Talk } from "./talk.ts"
const { Method } = await import(join(repo, "packages/protocol/src/core.ts"))
await up()
const account = await signIn("owner-q@example.test"), owner = await Actor.connect(account.token, account.userId), pc = await Computer.create("q"), rounds = Number(process.env.SOAK_ROUNDS ?? 12), many = Number(process.env.SOAK_MANY ?? 5)
const h = process.env.SOAK_REAL_SERVICE === "1" ? process.env.HOME! : join(pc.root, "home"); let bot = 0, stuck = 0, refused = 0
const dir = () => { const a = join(pc.root, "data/bridge/accounts"); return join(a, readdirSync(a)[0]!) }
const log = () => { const f = join(dir(), "logs/bridge.error.log"); return existsSync(f) ? readFileSync(f, "utf8") : spawnSync("journalctl", ["--user", "--no-pager", "-o", "cat", "--since", "-10min"], { maxBuffer: 1 << 28 }).stdout.toString() }
const ps = () => spawnSync("ps", ["-axww", "-o", "pid=,ppid=,stat=,etime=,args="], { encoding: "utf8", maxBuffer: 1 << 26 }).stdout.split("\n").filter((l) => l.includes(pc.root) || (/claude/.test(l) && process.env.SOAK_REAL_SERVICE === "1")).filter((l) => !/ps -ax|mcp-logs/.test(l)).map((l) => l.slice(0, 200))
await check("sign in and set up", async () => { await Bun.sleep(61_000); await pc.login(account.email); const r = await pc.run(["setup", "claude", "--folder", join(pc.root, "project"), "--json"], { timeout: 150_000 }); expect(r.code === 0, r.err || r.out); bot = (await pc.json(["bots", "list"])).bots[0].id; writeFileSync(join(dir(), "trace"), ""); return (await pc.run(["--version"])).out.trim() })
const settings = join(h, ".claude/settings.json"), kept = readFileSync(settings, "utf8")
await check(`${rounds} times ${many} new threads at once`, async () => {
  for (let i = 0; i < rounds; i++) {
    const never = process.env.SOAK_NEVER !== "0" && i % 2 === 0; expect((await pc.run(["bridge", "stop"], { timeout: 60_000 })).code === 0, "stop")
    if (never) { const c = join(h, ".claude"); for (const f of readdirSync(c)) rmSync(join(c, f), { recursive: true, force: true }); rmSync(join(h, ".claude.json"), { force: true }); writeFileSync(settings, kept) }
    expect((await pc.run(["bridge", "start"], { timeout: 60_000 })).code === 0, "start"); await Bun.sleep(1_000)
    const at = Date.now(), talks = await Promise.all(Array.from({ length: many }, async (_, k) => { const made: any = await owner.client.invokeUncheckedRaw(Method.CREATE_CHAT, { oneofKind: "createChat", createChat: { title: `q ${i}-${k}`, isPublic: false, participants: [{ userId: BigInt(owner.userId) }, { userId: BigInt(bot) }], agentContext: { botUserId: BigInt(bot), skills: [] } } }); const t = new Talk(owner, { chatId: Number(made.createChat.chat.id) }, bot), word = `q${i}x${k}`; for (;;) try { return { t, word, id: await t.say(`@text ${word}`) } } catch (e: any) { if (!/Internal server error/.test(String(e.message))) throw e; refused++; say(`  ${word} refused: ${String(e.message).slice(0, 70)}`) } }))
    const took = await Promise.all(talks.map(async ({ t, word, id }) => { try { await t.answer(id, new RegExp(word), 60_000, 0); return Math.round((Date.now() - at) / 100) / 10 } catch { return -1 } }))
    say(`  round ${i} ${never ? "Claude never run before" : "as usual"}: ${took.map((x) => x < 0 ? "NONE" : `${x}s`).join(" ")}`)
    for (const [k, x] of took.entries()) if (x < 0) {
      stuck++; const { t, word, id } = talks[k]!, chat = (t.target as any).chatId
      say(`  ${word} chat ${chat} shows`, JSON.stringify((await t.answers(id)).map((m) => m.text.slice(0, 160)))); for (const l of ps()) console.log("      " + l)
      for (const l of log().split("\n").filter((l) => l.slice(1, 24) >= new Date(at - 500).toISOString().slice(0, 23) && new RegExp(`chat=${chat}\\b|slow step|claude`).test(l)).slice(0, 60)) console.log("      " + l.slice(12, 260))
      let later = "never in 4 more minutes"; try { await t.answer(id, new RegExp(word), 240_000, 0); later = `after ${Math.round((Date.now() - at) / 1000)}s` } catch {} say(`  ${word} answered ${later}; the chat shows`, JSON.stringify((await t.answers(id)).map((m) => m.text.slice(0, 160))))
    }
    if (stuck >= 3) break
  }
  expect(!stuck, `${stuck} never answered within a minute`)
}, 60 * 60_000)
await pc.off(); const bad = finish(); await down(); process.exit(bad ? 1 : 0)
