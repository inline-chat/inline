// Codex and a plan's buttons at four moments. Real Codex, stand-in model. Which mode a turn ran in comes from Codex's own
// session file. SOAK_ROUNDS = seconds of the second case. With SOAK_LETTERS=1 it prints numbers and letters only.
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { check, expect, finish, say } from "./check.ts"
import { down, repo, up } from "./stack.ts"
import { Actor, Computer, signIn } from "./people.ts"
import { Talk } from "./talk.ts"
const { Method } = await import(join(repo, "packages/protocol/src/core.ts"))
const late = Number(process.env.SOAK_ROUNDS || 100), letters = process.env.SOAK_LETTERS === "1"
await up()
const account = await signIn("owner-c@example.test"), owner = await Actor.connect(account.token, account.userId), pc = await Computer.create("c"), h = process.env.SOAK_REAL_SERVICE === "1" ? process.env.HOME! : join(pc.root, "home")
const toml = join(h, ".codex/config.toml"); writeFileSync(toml, readFileSync(toml, "utf8").replace('model = "gpt-5"\n', ""))
let bot = 0, n = 0
const word = () => `c${Math.random().toString(36).slice(2, 7)}n${++n}x`
const files = (dir: string): string[] => existsSync(dir) ? readdirSync(dir, { recursive: true, withFileTypes: true }).filter((f) => f.isFile() && f.name.endsWith(".jsonl")).map((f) => join(f.parentPath, f.name)) : []
/** Every turn of the session that holds this word: what the person said and whether Codex ran it in plan mode. */
const turns = (inside: string) => {
  const file = files(join(h, ".codex/sessions")).find((f) => readFileSync(f, "utf8").includes(inside)), out: { mode: string; said: string }[] = []; if (!file) return out
  for (const line of readFileSync(file, "utf8").split("\n").filter(Boolean)) {
    const v = JSON.parse(line), p = v.payload
    if (v.type === "turn_context") out.push({ mode: p.collaboration_mode?.mode ?? "none", said: "" })
    if (out.length && v.type === "response_item" && p.type === "message" && p.role === "user") out.at(-1)!.said += p.content.map((c: any) => c.text ?? "").join(" ")
  }
  return out
}
const mode = (inside: string, said: string) => turns(inside).findLast((t) => t.said.includes(said))?.mode ?? "didn't run"
const command = async (t: Talk, text: string) => { const id = await t.say(text); return (await t.answer(id, /./, 60_000, 800)).map((m) => m.text).join(" | ") }
const ask = async (t: Talk, inside: string) => { const w = word(), id = await t.say(`@text ${w}`); await t.answer(id, (m) => m.text.includes(w) || /was not sent/.test(m.text), 120_000, 800); await Bun.sleep(500); return mode(inside, w) }
await check("sign in, set up", async () => {
  await Bun.sleep(61_000); await pc.login(account.email); const r = await pc.run(["setup", "codex", "--folder", join(pc.root, "project"), "--json"], { timeout: 200_000 }); expect(r.code === 0, (r.err || r.out).slice(0, 600))
  bot = Number((await pc.json(["bots", "list"])).bots.find((b: any) => b.username.toLowerCase().includes("codex")).id); return `${(await pc.run(["--version"])).out.trim()}, ${Bun.spawnSync(["codex", "--version"]).stdout.toString().trim()}`
}, 8 * 60_000)
if (!bot) { await pc.off(); await down(); process.exit(1) }
for (const [i, [what, between]] of ([
  ["at once", async () => {}],
  [`after ${late} seconds`, async () => { await Bun.sleep(late * 1_000) }],
  ["after /release", async (t: Talk) => { await command(t, "/release") }],
  ["after a restart of the bridge", async () => { const r = await pc.run(["bridge", "restart"], { timeout: 150_000 }); expect(r.code === 0, (r.err || r.out).slice(0, 300)); await Bun.sleep(5_000) }],
] as [string, (t: Talk) => Promise<void>][]).entries()) await check(letters ? `case ${i + 1}` : `a plan approved ${what}`, async () => {
  const made: any = await owner.client.invokeUncheckedRaw(Method.CREATE_CHAT, { oneofKind: "createChat", createChat: { title: `c ${++n}`, isPublic: false, participants: [{ userId: BigInt(owner.userId) }, { userId: BigInt(bot) }], agentContext: { botUserId: BigInt(bot), skills: [], configuration: { modelId: undefined, reasoningEffortId: undefined } } } })
  const t = new Talk(owner, { chatId: Number(made.createChat.chat.id) }, bot), first = word(); await t.answer(await t.say(`@text ${first}`), (m) => m.text.includes(first), 120_000, 800)
  const told = await command(t, "/plan"), w = word(), id = await t.say(`@proposed step ${w}`), card = (await t.answer(id, (m) => m.buttons.length > 0, 90_000, 1_000)).findLast((m) => m.buttons.length)!
  const planned = mode(first, w); expect(planned === "plan", letters ? "x" : `the plan itself was made in ${planned}, so this shows nothing; /plan said ${told}`)
  await between(t); await t.press(card, /^approve/i); await Bun.sleep(8_000)
  const work = mode(first, "Implement the plan."), next = await ask(t, first), after = (await t.answers(card.id - 1)).map((m) => m.text.slice(0, 80))
  if (letters) return [planned, work, next].map((m) => m.slice(0, 1)).join(" ")
  say(`  buttons ${JSON.stringify(card.buttons.map((b) => b.text))}; turns: ${JSON.stringify(turns(first).map((v) => `${v.mode}: ${v.said.slice(-60)}`))}; the chat: ${JSON.stringify(after)}`)
  expect(work === "default" && next === "default", `the approved work ran in: ${work}; the next message in: ${next}`); return `the approved work ran in ${work}, the next message in ${next}`
}, 8 * 60_000 + late * 1_000)
await pc.off(); const bad = finish(); await down(); process.exit(bad ? 1 : 0)
