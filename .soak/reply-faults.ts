// A reply without a mention is for the agent when the agent wrote the message it answers. For answers from before its last start the bridge asks Inline (get_messages).
// That call fails here, one time or three, in every way a call can fail. Is the reply still answered exactly once? Without a failure it has to be, that's checked first and last.
// Needs the server copy with src/soakCount.ts. SOAK_FAULTS, SOAK_TIMES and SOAK_CHATS narrow it down.
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { check, expect, finish, say } from "./check.ts"
import { down, repo, up } from "./stack.ts"
import { Actor, Computer, signIn } from "./people.ts"
import { Talk } from "./talk.ts"
const { Method } = await import(join(repo, "packages/protocol/src/core.ts")), counts = process.env.SOAK_SERVER_COUNT!, armed = process.env.SOAK_SERVER_FAULTS!, wait = Number(process.env.SOAK_WAIT ?? 50_000)
const list = (name: string, all: string) => (process.env[name] ?? all).split(",")
const faults = list("SOAK_FAULTS", "refuse,error,cut,answerlost"), times = list("SOAK_TIMES", "1,3").map(Number), places = list("SOAK_CHATS", "thread,group,direct")
writeFileSync(armed, "{}"); await up()
const account = await signIn("owner-r@example.test"), owner = await Actor.connect(account.token, account.userId), pc = await Computer.create("r"); let bot: any, n = 0
const bridgeLog = () => { const a = join(pc.root, "data/bridge/accounts"), f = join(a, readdirSync(a)[0]!, "logs/bridge.error.log"); return existsSync(f) ? readFileSync(f, "utf8").split("\n") : [] }
const fired = (id: string) => existsSync(counts) ? readFileSync(counts, "utf8").split("\n").filter((l) => l.includes(`"fault"`) && l.includes(`"${id}"`)).length : 0
const chats: Record<string, { talk: Talk; answer: number }> = {}
await check("sign in, set up, one answer in every chat", async () => {
  await Bun.sleep(61_000); await pc.login(account.email); const r = await pc.run(["setup", process.env.SOAK_AGENT ?? "claude", "--folder", join(pc.root, "project"), "--json"], { timeout: 200_000 }); expect(r.code === 0, (r.err || r.out).slice(0, 600))
  bot = (await pc.json(["bots", "list"])).bots.find((b: any) => b.username.toLowerCase().includes(process.env.SOAK_AGENT ?? "claude")); expect(bot, "no bot")
  for (const place of places) {
    const made: any = place === "direct" ? undefined : await owner.client.invokeUncheckedRaw(Method.CREATE_CHAT, { oneofKind: "createChat", createChat: { title: `r ${place}`, isPublic: false, participants: [{ userId: BigInt(owner.userId) }, { userId: BigInt(bot.id) }], ...(place === "thread" ? { agentContext: { botUserId: BigInt(bot.id), skills: [] } } : {}) } })
    const talk = new Talk(owner, made ? { chatId: Number(made.createChat.chat.id) } : { userId: bot.id }, bot.id), word = `s${++n}x0q`; await Bun.sleep(1_000)
    const sent = await talk.say(`${place === "group" ? `@${bot.username}\n` : ""}@text ${word}`), all = await talk.answer(sent, new RegExp(word), 120_000)
    chats[place] = { talk, answer: all.find((m) => m.text.includes(word))!.id }
  }
  return (await pc.run(["--version"])).out.trim()
})
// Only now does the bridge no longer remember that it wrote these answers.
await check("the bridge starts again", async () => { const r = await pc.run(["bridge", "restart"], { timeout: 150_000 }); expect(r.code === 0, (r.err || r.out).slice(0, 400)); await Bun.sleep(5_000) })
const table: Record<string, number> = {}, tally = (k: string) => { table[k] = (table[k] ?? 0) + 1 }
const one = async (place: string, fault = "", many = 0) => {
  const { talk, answer } = chats[place]!, word = `r${++n}x0q`, id = `case-${n}`, from = bridgeLog().length; if (fault) writeFileSync(armed, JSON.stringify({ id, method: "GET_MESSAGES", fault, times: many }))
  const sent = await talk.say(`@text ${word}`, { replyToMsgId: answer }), at = Date.now(); try { await talk.answer(sent, new RegExp(word), wait, 0) } catch {}
  const seconds = Math.round((Date.now() - at) / 100) / 10; await Bun.sleep(2_000); const hits = fired(id); writeFileSync(armed, "{}")
  const good = (await talk.answers(sent)).filter((m) => m.text.includes(word) && !/could not|can't/i.test(m.text)).length, name = fault ? `${fault} x${many} (hit ${hits})` : "nothing fails"
  const verdict = fault && !hits ? "the bridge didn't ask" : good === 1 ? "answered" : good ? "ANSWERED TWICE" : "LOST, nothing in the chat"
  tally(`${place}, ${fault ? "a failed lookup" : "nothing fails"}: ${verdict}`); say(`  ${place}, ${name}: ${verdict} after ${seconds} s`)
  if (good !== 1) for (const l of bridgeLog().slice(from).filter((l) => /WARN|ERROR/.test(l) && !/LiveConflict|run state/.test(l)).slice(0, 3)) say(`      ${l.slice(1, 260)}`)
  if (fault) { // The next case starts with a bridge that answers again.
    const w = `d${n}x1q`, d = await talk.say(`@${bot.username}\n@text ${w}`); try { await talk.answer(d, new RegExp(w), 90_000, 0) } catch { tally(`${place}: silent for 90 s after a case`); say(`  ${place}: silent for 90 s after case ${n}`) }
  }
}
await check("replies to an answer from before the start", async () => { for (const place of places) { await one(place); for (const fault of faults) for (const many of times) await one(place, fault, many); await one(place) } }, 2 * 3_600_000)
for (const [k, v] of Object.entries(table)) say(`= ${k}: ${v}`)
await pc.off(); const failed = finish(); await down(); process.exit(failed || Object.keys(table).some((k) => /LOST|TWICE/.test(k)) ? 1 : 0)
