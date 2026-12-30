// Someone else with access writes to the agent. The bridge asks Inline who may use the agent (list_agent_grants) the first time after its start.
// That call fails here, one time or three, in every way a call can fail. Is the message still answered exactly once, and is the guest never told they have no access? A person without access has to get no answer, that's checked last.
// Needs the server copy with src/soakCount.ts. SOAK_FAULTS and SOAK_TIMES narrow it down.
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { check, expect, finish, say } from "./check.ts"
import { down, repo, up } from "./stack.ts"
import { Actor, Computer, signIn } from "./people.ts"
import { Talk } from "./talk.ts"
const { Method } = await import(join(repo, "packages/protocol/src/core.ts")), counts = process.env.SOAK_SERVER_COUNT!, armed = process.env.SOAK_SERVER_FAULTS!, wait = Number(process.env.SOAK_WAIT ?? 50_000)
const list = (name: string, all: string) => (process.env[name] ?? all).split(","), faults = list("SOAK_FAULTS", "refuse,error,cut,answerlost"), times = list("SOAK_TIMES", "1,3").map(Number)
writeFileSync(armed, "{}"); await up()
const account = await signIn("owner-g@example.test"), guestAccount = await signIn("guest-g@example.test"), otherAccount = await signIn("other-g@example.test"), pc = await Computer.create("g"); let bot: any, n = 0; const chats: Record<string, Talk> = {}
const owner = await Actor.connect(account.token, account.userId), guest = await Actor.connect(guestAccount.token, guestAccount.userId), other = await Actor.connect(otherAccount.token, otherAccount.userId)
const bridgeLog = () => { const a = join(pc.root, "data/bridge/accounts"), f = join(a, readdirSync(a)[0]!, "logs/bridge.error.log"); return existsSync(f) ? readFileSync(f, "utf8").split("\n") : [] }
const fired = (id: string) => existsSync(counts) ? readFileSync(counts, "utf8").split("\n").filter((l) => l.includes(`"fault"`) && l.includes(`"${id}"`)).length : 0
await check("sign in, set up, give the guest access", async () => {
  await Bun.sleep(61_000); await pc.login(account.email); const r = await pc.run(["setup", process.env.SOAK_AGENT ?? "claude", "--folder", join(pc.root, "project"), "--json"], { timeout: 200_000 }); expect(r.code === 0, (r.err || r.out).slice(0, 600))
  bot = (await pc.json(["bots", "list"])).bots.find((b: any) => b.username.toLowerCase().includes(process.env.SOAK_AGENT ?? "claude")); expect(bot, "no bot")
  // Each of them in a group with the agent, made by the owner.
  for (const [k, person] of [["guest", guest], ["other", other]] as const) { const made: any = await owner.client.invokeUncheckedRaw(Method.CREATE_CHAT, { oneofKind: "createChat", createChat: { title: `g ${k}`, isPublic: false, participants: [owner.userId, bot.id, person.userId].map((id) => ({ userId: BigInt(id) })) } }); chats[k] = new Talk(person, { chatId: Number(made.createChat.chat.id) }, bot.id) }
  await pc.json(["bots", "access", "grant", "--bot-user-id", String(bot.id), "--user-id", String(guest.userId)]); return (await pc.run(["--version"])).out.trim()
})
/** Only a bridge that has just started doesn't know yet who has access. */
const again = async () => { const r = await pc.run(["bridge", "restart"], { timeout: 150_000 }); expect(r.code === 0, (r.err || r.out).slice(0, 400)); await Bun.sleep(5_000) }
const table: Record<string, number> = {}, tally = (k: string) => { table[k] = (table[k] ?? 0) + 1 }
const one = async (fault = "", many = 0) => {
  await again(); const word = `g${++n}x0q`, id = `case-${n}`, from = bridgeLog().length; if (fault) writeFileSync(armed, JSON.stringify({ id, method: "LIST_AGENT_GRANTS", fault, times: many }))
  const talk = chats.guest!, sent = await talk.say(`@${bot.username}\n@text ${word}`), at = Date.now(); try { await talk.answer(sent, new RegExp(word), wait, 0) } catch {}
  const seconds = Math.round((Date.now() - at) / 100) / 10; await Bun.sleep(2_000); const hits = fired(id); writeFileSync(armed, "{}")
  const all = await talk.answers(sent), good = all.filter((m) => m.text.includes(word)).length, rest = all.filter((m) => !m.text.includes(word)).map((m) => m.text.slice(0, 160)), name = fault ? `${fault} x${many} (hit ${hits})` : "nothing fails"
  const verdict = fault && !hits ? "the bridge didn't ask" : good > 1 ? "ANSWERED TWICE" : good ? (rest.length ? "ANSWERED, WITH SOMETHING ELSE BESIDE IT" : "answered") : rest.length ? "LOST, the chat says something" : "LOST, nothing in the chat"
  tally(`${fault ? "a failed lookup" : "nothing fails"}: ${verdict}`); say(`  ${name}: ${verdict} after ${seconds} s${rest.length ? " " + JSON.stringify(rest) : ""}`)
  if (good !== 1) for (const l of bridgeLog().slice(from).filter((l) => /WARN|ERROR/.test(l) && !/LiveConflict|run state/.test(l)).slice(0, 3)) say(`      ${l.slice(1, 260)}`)
}
await check("a guest writes", async () => { await one(); for (const fault of faults) for (const many of times) await one(fault, many); await one() }, 2 * 3_600_000)
await check("the third person", async () => {
  const t = chats.other!; for (const fault of ["", "refuse"]) { const word = `x${++n}x0q`; await again(); if (fault) { writeFileSync(armed, JSON.stringify({ id: `case-${n}`, method: "LIST_AGENT_GRANTS", fault, times: 3 })) }
    const sent = await t.say(`@${bot.username}\n@text ${word}`); await Bun.sleep(40_000); writeFileSync(armed, "{}"); const all = await t.answers(sent); expect(!all.some((m) => m.text.trim() === word), `UNEXPECTED ANSWER: ${JSON.stringify(all.map((m) => m.text))}`); say(`  third person, ${fault || "nothing fails"}: ${JSON.stringify(all.map((m) => m.text.slice(0, 160)))}`) }
}, 300_000)
for (const [k, v] of Object.entries(table)) say(`= ${k}: ${v}`)
await pc.off(); const failed = finish(); await down(); process.exit(failed || Object.keys(table).some((k) => /LOST|TWICE|BESIDE/.test(k)) ? 1 : 0)
