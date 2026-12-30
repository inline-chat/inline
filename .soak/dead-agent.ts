// The agent's own process dies on the person's computer, during an answer or between two messages.
// What does the chat say, and what brings it back: writing again, a new thread, /release, restarting the bridge, or waiting (SOAK_ROUNDS = minutes)?
import { spawnSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { check, expect, finish, say } from "./check.ts"
import { down, home, repo, up } from "./stack.ts"
import { Actor, Computer, signIn } from "./people.ts"
import { Talk } from "./talk.ts"
const { Method } = await import(join(repo, "packages/protocol/src/core.ts"))
const kind = process.env.SOAK_AGENT ?? "claude", minutes = Number(process.env.SOAK_ROUNDS ?? 33)
await up()
const account = await signIn("owner-d@example.test"), owner = await Actor.connect(account.token, account.userId), pc = await Computer.create("d"); let bot = 0, n = 0
const all = () => spawnSync("ps", ["-axww", "-o", "pid=,ppid=,args="], { encoding: "utf8" }).stdout.split("\n").map((l) => l.trim().split(/\s+/))
const bridge = () => Number(all().find((l) => l.join(" ").includes(`${pc.root}/`) && / bridge run /.test(l.join(" ")))?.[0] ?? 0)
const kids = () => { const a = all(), mine = new Set([bridge()]); for (let grew = true; grew;) { grew = false; for (const [p, pp] of a) if (mine.has(Number(pp)) && !mine.has(Number(p))) { mine.add(Number(p)); grew = true } } mine.delete(bridge()); return [...mine] }
const thread = async (title: string) => { const made: any = await owner.client.invokeUncheckedRaw(Method.CREATE_CHAT, { oneofKind: "createChat", createChat: { title, isPublic: false, participants: [{ userId: BigInt(owner.userId) }, { userId: BigInt(bot) }], agentContext: { botUserId: BigInt(bot), skills: [] } } }); await Bun.sleep(1_000); return new Talk(owner, { chatId: Number(made.createChat.chat.id) }, bot) }
/** Writes once. Answered, or what the chat said instead; and how many earlier messages the model saw. */
const ask = async (talk: Talk, ms = 25_000) => {
  const w = `d${++n}x0q`, sent = await talk.say(`@text ${w}`); try { await talk.answer(sent, new RegExp(w), ms, 1_000) } catch {}
  const said = await talk.answers(sent), ok = said.some((m) => m.text.includes(w)), line = readFileSync(join(home, "model.jsonl"), "utf8").trim().split("\n").filter((l) => l.includes(w)).at(-1)
  let turns = 0; try { turns = JSON.parse(line ?? "{}").turns ?? 0 } catch {}
  return ok ? `ANSWERED (model saw ${turns})` : `NOT ANSWERED ${JSON.stringify(said.map((m) => m.text.slice(0, 200)))}`
}
const die = async (talk: Talk, during: boolean) => {
  let sent = 0; if (during) { sent = await talk.say(`@slow 150\ndying ${++n}`); await Bun.sleep(5_000) }
  const k = kids(); expect(k.length, "no agent process"); for (const p of k) try { process.kill(p, "SIGKILL") } catch {}
  await Bun.sleep(8_000); say(`  the agent died ${during ? "during an answer" : "between messages"} (${k.length} processes); the chat: ${during ? JSON.stringify((await talk.answers(sent)).map((m) => m.text.slice(-160))) : "-"}`)
}
const ways: Record<string, (talk: Talk) => Promise<void>> = {
  "nothing but writing": async () => {},
  "a restart of the bridge": async () => { const r = await pc.run(["bridge", "restart"], { timeout: 150_000 }); expect(r.code === 0, (r.err || r.out).slice(0, 300)); await Bun.sleep(5_000) },
  "/release": async (t) => { const id = await t.say("/release"); await Bun.sleep(6_000); say(`  /release said ${JSON.stringify((await t.answers(id)).map((m) => m.text.slice(0, 200)))}`) },
  "/new in the direct chat": async (t) => { const id = await t.say("/new"); await Bun.sleep(6_000); say(`  /new said ${JSON.stringify((await t.answers(id)).map((m) => m.text.slice(0, 200)))}`) },
  [`${minutes} minutes of waiting`]: async () => { await Bun.sleep(minutes * 60_000) },
}
await check("sign in, set up", async () => { await Bun.sleep(61_000); await pc.login(account.email); const r = await pc.run(["setup", kind, "--folder", join(pc.root, "project"), "--json"], { timeout: 200_000 }); expect(r.code === 0, (r.err || r.out).slice(0, 600)); bot = (await pc.json(["bots", "list"])).bots.find((b: any) => b.username.toLowerCase().includes(kind)).id; return (await pc.run(["--version"])).out.trim() })
for (const during of [true, false]) for (const [name, way] of Object.entries(ways)) await check(`died ${during ? "during an answer" : "between messages"}, then ${name}`, async () => {
  const talk = await thread(`d ${name}`), other = await thread(`other ${name}`); expect((await ask(talk, 60_000)).startsWith("ANSWERED"), "not even the first message"); await ask(talk); await die(talk, during)
  const first = await ask(talk), second = await ask(talk), fresh = await ask(other, 60_000); say(`  first message after: ${first}`); say(`  second: ${second}`); say(`  a new thread meanwhile: ${fresh}`)
  await way(talk); const after = await ask(talk, 60_000); say(`  after ${name}: ${after}`); expect(after.startsWith("ANSWERED") && fresh.startsWith("ANSWERED"), `same chat after ${name}: ${after.slice(0, 200)}; new thread: ${fresh.slice(0, 120)}`); return `after the death ${first.split(" (")[0]!.slice(0, 13)}, ${second.slice(0, 13)}; after ${name}: ${after}`
}, (minutes + 8) * 60_000)
const failed = finish(); await pc.off(); await down(); process.exit(failed ? 1 : 0)
