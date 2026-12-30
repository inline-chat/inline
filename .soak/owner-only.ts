// Grok Bot answers only its owner, in their direct chat. Who asks anywhere else gets one sentence, and grok.com (grok.ts stands in for it) never sees the message.
// A real Inline server, a real bridge, also across a restart. Needs a build that reads SOAK_GROK_URL (agent "grok" from a branch, or grok-stand-in-build.sh).
import { spawn } from "node:child_process"
import { mkdirSync, openSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { check, expect, finish, say } from "./check.ts"
import { background, down, home, repo, serverPort, until, up } from "./stack.ts"
import { Actor, Computer, signIn } from "./people.ts"
import { Talk } from "./talk.ts"
const { Method } = await import(join(repo, "packages/protocol/src/core.ts"))
await up()
const account = await signIn("owner-o@example.test"), guestAccount = await signIn("guest-o@example.test"), otherAccount = await signIn("other-o@example.test")
const owner = await Actor.connect(account.token, account.userId), guest = await Actor.connect(guestAccount.token, guestAccount.userId), other = await Actor.connect(otherAccount.token, otherAccount.userId), pc = await Computer.create("o")
const grokLog = join(home, "grok.jsonl"), log = join(home, "bridge.log"), data = join(pc.root, "data"); writeFileSync(grokLog, "")
background("grok", "bun", ["--no-env-file", join(import.meta.dir, "grok.ts")], { PATH: process.env.PATH!, GROK_PORT: String(serverPort + 4), GROK_LOG: grokLog }); pc.env.SOAK_GROK_URL = `ws://127.0.0.1:${serverPort + 4}/ws/bot/`
let bot: any, config = "", bridge: ReturnType<typeof spawn>, n = 0
const start = () => { const out = openSync(log, "a"); bridge = spawn(pc.bin, ["bridge", "run", "--config", config], { cwd: join(pc.root, "project"), env: { ...pc.env, RUST_LOG: "info" }, stdio: ["ignore", out, out], detached: true }) }
const stop = async () => { const gone = new Promise((d) => bridge.once("exit", d)); bridge.kill("SIGTERM"); await Promise.race([gone, Bun.sleep(40_000)]) }
const word = () => `o${++n}x0q`, asked = () => readFileSync(grokLog, "utf8"), sentence = /^I only answer .+ in a direct message for now\. Answering here is coming soon with an update\.$/
const group = async (title: string, people: any[]) => Number(((await owner.client.invokeUncheckedRaw(Method.CREATE_CHAT, { oneofKind: "createChat", createChat: { title, isPublic: false, participants: [owner.userId, bot.id, ...people.map((p) => p.userId)].map((id) => ({ userId: BigInt(id) })) } })) as any).createChat.chat.id)
await check("sign in, set up, give one person access", async () => {
  await Bun.sleep(61_000); await pc.login(account.email); mkdirSync(join(data, "grokbot"), { recursive: true, mode: 0o700 }); writeFileSync(join(data, "grokbot/session.json"), JSON.stringify({ sso: "stand-in" }), { mode: 0o600 })
  const r = await pc.run(["setup", "grok-bot", "--no-service", "--chrome", "/usr/bin/false"], { timeout: 200_000 }); expect(r.code === 0, (r.err || r.out).slice(0, 600)); expect(/only answers you, in a direct message/.test(r.out), r.out.slice(0, 600))
  const accounts = join(data, "bridge/accounts"); config = join(accounts, readdirSync(accounts)[0]!, "config.json"); bot = (await pc.json(["bots", "list"])).bots.find((b: any) => /grokbot/i.test(b.username))
  await pc.json(["bots", "access", "grant", "--bot-user-id", String(bot.id), "--user-id", String(guest.userId)]); start()
  for (const args of [["bots", "access", "list"], ["bots", "access", "list", "--bot-user-id", String(bot.id)]]) { const l = await pc.run(args); expect(l.code === 0 && /only answers you, in a direct message/.test(l.out), `${args.join(" ")}: ${(l.err || l.out).slice(0, 400)}`) }
  return (await pc.run(["--version"])).out.trim()
}, 8 * 60_000)
if (!bot) { await down(); process.exit(1) }
// A direct chat is opened first, as the apps do.
await guest.client.invokeUncheckedRaw(Method.GET_CHAT, { oneofKind: "getChat", getChat: { peerId: { type: { oneofKind: "user", user: { userId: BigInt(bot.id) } } } } } as any)
const own = new Talk(owner, { userId: bot.id }, bot.id), shared = await group("o group", [guest, other])
const places: [string, () => Talk, string][] = [["the owner in a group", () => new Talk(owner, { chatId: shared }, bot.id), `@${bot.username} `], ["someone with access in a group", () => new Talk(guest, { chatId: shared }, bot.id), `@${bot.username} `], ["someone with access in their direct chat", () => new Talk(guest, { userId: bot.id }, bot.id), ""]]
const all: { talk: Talk; id: number; w: string }[] = []
const round = async (when: string) => {
  await check(`${when}: the owner's direct chat`, async () => { const w = word(), id = await own.say(`say ${w}`), got = await own.answer(id, new RegExp(w), 90_000); expect(got.filter((m) => m.text.includes(w)).length === 1 && asked().includes(w), JSON.stringify(got.map((m) => m.text))); return "" })
  for (const [name, make, lead] of places) await check(`${when}: ${name}`, async () => {
    const talk = make(), w = word(), id = await talk.say(`${lead}say ${w}`); await until("an answer", async () => (await talk.answers(id)).length > 0, 30_000, 500).catch(() => {}); await Bun.sleep(4_000)
    const got = (await talk.answers(id)).map((m) => m.text); say(`  ${JSON.stringify(got)}`); expect(!asked().includes(w), "the agent was asked"); expect(got.length === 1 && sentence.test(got[0]!), "not the one sentence"); all.push({ talk, id, w }); return ""
  })
  // Inline itself takes the name of a bot out when the writer has no access to it.
  for (const [name, who, lead] of [["a message in the group that doesn't name the bot", guest, ""], ["someone without access in the group", other, `@${bot.username} `]] as const) await check(`${when}: ${name}`, async () => { const talk = new Talk(who, { chatId: shared }, bot.id), w = word(), id = await talk.say(`${lead}just us ${w}`); await Bun.sleep(6_000); expect(!(await talk.answers(id)).length && !asked().includes(w), "it said something"); return "" })
}
await round("at first")
await check("a restart says nothing again", async () => { const count = async () => { let c = 0; for (const a of all) c += (await a.talk.read()).filter((m) => m.from === bot.id).length; return c }; const before = await count(); await stop(); start(); await Bun.sleep(15_000); const after = await count(); expect(before === after && all.every((a) => !asked().includes(a.w)), `${before} → ${after}`); return `${after} messages, as before` })
await round("after a restart")
await stop(); const bad = finish(); await down(); process.exit(bad ? 1 : 0)
