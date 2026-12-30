// /clear with Claude Code: does the thread stay, does the next message start in a session that knows nothing from before, also after a restart of the bridge and in one that waited?
// And does /fork keep plan mode? Real Claude Code, stand-in model; what the agent was told is read from Claude Code's own session files.
import { existsSync, readFileSync, readdirSync } from "node:fs"
import { basename, join } from "node:path"
import { check, expect, finish } from "./check.ts"
import { down, home, repo, until, up } from "./stack.ts"
import { Actor, Computer, signIn } from "./people.ts"
import { Talk } from "./talk.ts"
const { Method } = await import(join(repo, "packages/protocol/src/core.ts"))
await up()
const account = await signIn("owner-c@example.test"), owner = await Actor.connect(account.token, account.userId), pc = await Computer.create("c"), h = process.env.SOAK_REAL_SERVICE === "1" ? process.env.HOME! : join(pc.root, "home")
let bot = 0, n = 0
const files = (dir: string): string[] => existsSync(dir) ? readdirSync(dir, { recursive: true, withFileTypes: true }).filter((f) => f.isFile() && f.name.endsWith(".jsonl")).map((f) => join(f.parentPath, f.name)) : []
const holding = (word: string) => files(join(h, ".claude/projects")).filter((f) => !f.includes("/subagents/") && readFileSync(f, "utf8").includes(word))
const word = () => `c${Math.random().toString(36).slice(2, 7)}n${++n}x`
const requests = () => readFileSync(join(home, "model.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l))
const mode = (file: string, w: string) => { let last = "not noted"; for (const line of readFileSync(file, "utf8").split("\n").filter(Boolean)) { const v = JSON.parse(line); if (v.permissionMode) last = v.permissionMode; if (v.type === "user" && line.includes(w)) return v.permissionMode ?? last } return last }
class Thread extends Talk {
  words: string[] = []
  /** One message; the session file it is in. */
  async ask() {
    const w = word(), id = await this.say(`@text ${w}`); await this.answer(id, new RegExp(w), 120_000, 800); await Bun.sleep(400); this.words.push(w)
    const in_ = holding(w); expect(in_.length === 1, `${w} is in ${in_.length} sessions`); return { w, file: in_[0]!, session: basename(in_[0]!, ".jsonl") }
  }
  async command(text: string) { const id = await this.say(text); return (await this.answer(id, /./, 60_000, 800)).map((m) => m.text).join(" | ") }
  /** /clear, and then none of the words from before may be in the next message's session. */
  async clears(between?: () => Promise<unknown>) {
    const old = [...this.words], told = await this.command("/clear"); expect(told.startsWith("Cleared. This thread and its messages stay"), told); await between?.()
    const next = await this.ask(), text = readFileSync(next.file, "utf8"), knows = old.filter((w) => text.includes(w)); expect(!knows.length, `the new session knows ${knows.length} of ${old.length} earlier messages`)
    const chat = (await this.read()).map((m) => m.text).join("\n"); expect(old.every((w) => chat.includes(w)), "messages are gone from the thread"); return next
  }
}
const thread = async () => { const made: any = await owner.client.invokeUncheckedRaw(Method.CREATE_CHAT, { oneofKind: "createChat", createChat: { title: `c ${++n}`, isPublic: false, participants: [{ userId: BigInt(owner.userId) }, { userId: BigInt(bot) }], agentContext: { botUserId: BigInt(bot), skills: [], configuration: {} } } }); return new Thread(owner, { chatId: Number(made.createChat.chat.id) }, bot) }
const restart = async () => { const r = await pc.run(["bridge", "restart"], { timeout: 150_000 }); expect(r.code === 0, (r.err || r.out).slice(0, 300)); await Bun.sleep(5_000) }
await check("sign in, set up", async () => {
  await Bun.sleep(61_000); await pc.login(account.email); const r = await pc.run(["setup", "claude", "--folder", join(pc.root, "project"), "--json"], { timeout: 200_000 }); expect(r.code === 0, (r.err || r.out).slice(0, 600))
  bot = (await pc.json(["bots", "list"])).bots.find((b: any) => b.username.toLowerCase().includes("claude")).id; return (await pc.run(["--version"])).out.trim()
}, 8 * 60_000)
if (!bot) { await pc.off(); await down(); process.exit(1) }
const places: [string, () => Promise<Thread>][] = [["a thread", thread], ["the direct chat", async () => new Thread(owner, { userId: bot }, bot)]]
for (const [name, make] of places) {
  const t = await make()
  await check(`${name}: /clear, then two messages`, async () => { const a = await t.ask(), b = await t.ask(); expect(a.session === b.session, "two sessions before"); const c = await t.clears(), d = await t.ask(); expect(c.session !== a.session && d.session === c.session, `${a.session} ${c.session} ${d.session}`); return `${a.session.slice(0, 8)} → ${c.session.slice(0, 8)}` }, 5 * 60_000)
  await check(`${name}: goes on in the new session after a restart`, async () => { const before = await t.ask(); await restart(); const after = await t.ask(); expect(before.session === after.session, "another session"); return after.session.slice(0, 8) }, 5 * 60_000)
  await check(`${name}: a restart, /clear before anything else, and a message`, async () => { const before = await t.ask(); await restart(); const after = await t.clears(); expect(before.session !== after.session, "the same session"); return "" }, 5 * 60_000)
  await check(`${name}: /clear, a restart, and a message`, async () => { const before = await t.ask(), after = await t.clears(restart); expect(before.session !== after.session, "the same session"); return "" }, 5 * 60_000)
  await check(`${name}: /clear while Claude works`, async () => { const w = word(), id = await t.say(`@sleep 9000\n@text ${w}`); await until("the request", () => requests().some((r) => JSON.stringify(r).includes(w)), 60_000, 200); const told = await t.command("/clear"); await t.answer(id, new RegExp(w), 60_000); expect(/is working\. Stop it first, then \/clear/.test(told), told); return told.slice(0, 120) }, 5 * 60_000)
  await check(`${name}: /clear, /plan and a message`, async () => { await t.ask(); const next = await t.clears(async () => { const told = await t.command("/plan"); expect(told.startsWith("Plan mode: "), told) }); const ran = mode(next.file, next.w); expect(ran === "plan", ran); return ran }, 5 * 60_000)
}
await check("a fork of a thread in plan mode", async () => {
  const t = await thread(); await t.ask(); await t.command("/plan"); const at = await t.ask(), w = word(); await t.say(`/fork @text ${w}`); await until("the fork's message", () => requests().some((r) => JSON.stringify(r).includes(w)), 90_000, 500); await Bun.sleep(3_000)
  const file = holding(w).find((f) => f !== at.file)!, ran = mode(file, w); expect(ran === "plan", `the thread ran in ${mode(at.file, at.w)}, its fork in ${ran}`); return ran
}, 5 * 60_000)
await pc.off(); const bad = finish(); await down(); process.exit(bad ? 1 : 0)
