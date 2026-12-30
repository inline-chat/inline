// A bridge that stopped while an agent was starting leaves a session with nothing said in it. What do the thread's next messages get?
import { readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { check, expect, finish, say } from "./check.ts"
import { down, repo, up } from "./stack.ts"
import { Actor, Computer, signIn } from "./people.ts"
import { Talk } from "./talk.ts"
const { Method } = await import(join(repo, "packages/protocol/src/core.ts"))
await up()
const account = await signIn("owner-b@example.test"), owner = await Actor.connect(account.token, account.userId), pc = await Computer.create("b"), bots: Record<string, number> = {}
await check("sign in and set up both", async () => { await Bun.sleep(61_000); await pc.login(account.email); for (const kind of ["claude", "codex"]) { const r = await pc.run(["setup", kind, "--folder", join(pc.root, "project"), "--json"], { timeout: 150_000 }); expect(r.code === 0, r.err || r.out) } for (const b of (await pc.json(["bots", "list"])).bots) bots[/claude/i.test(b.username ?? b.name) ? "claude" : "codex"] = b.id; return JSON.stringify(bots) })
const files = (kind: string) => { const root = join(pc.root, "home", kind === "claude" ? ".claude/projects" : ".codex/sessions"); try { return (readdirSync(root, { recursive: true }) as string[]).filter((f) => f.endsWith(".jsonl")).map((f) => join(root, f)) } catch { return [] } }
for (const kind of ["claude", "codex"]) for (const left of ["only its title", "nothing"]) await check(`${kind}: ${left} left of the session`, async () => {
  const before = new Set(files(kind)), bot = bots[kind]!
  const made: any = await owner.client.invokeUncheckedRaw(Method.CREATE_CHAT, { oneofKind: "createChat", createChat: { title: `b ${kind} ${left}`, isPublic: false, participants: [{ userId: BigInt(owner.userId) }, { userId: BigInt(bot) }], agentContext: { botUserId: BigInt(bot), skills: [] } } })
  const t = new Talk(owner, { chatId: Number(made.createChat.chat.id) }, bot), first = await t.say("@text one"); await t.answer(first, /one/, 90_000); await Bun.sleep(2_000)
  expect((await pc.run(["bridge", "stop"], { timeout: 60_000 })).code === 0, "stop failed")
  const mine = files(kind).filter((f) => !before.has(f)); expect(mine.length === 1, `${mine.length} new session files`)
  if (left === "nothing") rmSync(mine[0]!); else writeFileSync(mine[0]!, readFileSync(mine[0]!, "utf8").split("\n").filter((l) => kind === "claude" ? /"type":"(custom-title|ai-title|agent-name|mode|permission-mode)"/.test(l) : /"type":"session_meta"/.test(l)).join("\n") + "\n")
  expect((await pc.run(["bridge", "start"], { timeout: 60_000 })).code === 0, "start failed")
  const shown: string[] = []; let works = false
  for (const word of ["two", "three", "four"]) { const id = await t.say(`@text ${word}`); let a: any[] = []; for (let i = 0; i < 25; i++) { await Bun.sleep(1_000); a = await t.answers(id); if (i > 5 && a.length && !/^Working/.test(a.at(-1).text)) break } shown.push(`${word}: ${JSON.stringify(a.map((m) => m.text.slice(0, 220)))}`); works = a.some((m) => new RegExp(`^${word}|\\b${word}$`).test(m.text)) }
  for (const line of shown) say("     ", line)
  expect(works, "the thread never works again"); return "goes on"
}, 6 * 60_000)
await pc.off(); const bad = finish(); await down(); process.exit(bad ? 1 : 0)
