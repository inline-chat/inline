// Messages sent while the bridge is starting: is every one answered, without another message to wake it?
import { cpSync, existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { Database } from "bun:sqlite"
import { spawnSync } from "node:child_process"
import { check, expect, finish, say } from "./check.ts"
import { down, home, repo, up } from "./stack.ts"
import { Actor, Computer, signIn } from "./people.ts"
import { Talk } from "./talk.ts"
const { Method } = await import(join(repo, "packages/protocol/src/core.ts"))
await up()
const kind = process.env.SOAK_AGENT ?? "claude", rounds = Number(process.env.SOAK_ROUNDS ?? 24), account = await signIn("owner-s@example.test"), owner = await Actor.connect(account.token, account.userId), pc = await Computer.create("s")
let dm!: Talk, bot = 0
await check("sign in and set up", async () => { await Bun.sleep(61_000); await pc.login(account.email); const r = await pc.run(["setup", kind, "--folder", join(pc.root, "project"), "--json"], { timeout: 150_000 }); expect(r.code === 0, r.err || r.out); bot = (await pc.json(["bots", "list"])).bots[0].id; dm = new Talk(owner, { userId: bot }, bot); const id = await dm.say("@text ready"); await dm.answer(id, /ready/, 60_000); const accounts = join(pc.root, 'data/bridge/accounts'); for (const a of readdirSync(accounts)) writeFileSync(join(accounts, a, 'trace'), ''); return (await pc.run(["--version"])).out.trim() })
const took: string[] = [], late: string[] = [], told: string[] = [], asked: { t: Talk; id: number; word: string }[] = []
/** The bridge said what became of it: the person knows, so it isn't lost. */
const explained = /restarted before this ran|stay pending in Inline|before the restart|may not have received|could not start|^Stopped after|Stopped\b/m
/** The bridge's own trace since a moment, without the replay of old input. */
const trace = (since: number) => { const accounts = join(pc.root, 'data/bridge/accounts'), a = readdirSync(accounts)[0]!, from = new Date(since - 300).toISOString().slice(0, 23)
  const file = join(accounts, a, 'logs/bridge.error.log')
  const lines = (existsSync(file) ? readFileSync(file, 'utf8') : spawnSync('journalctl', ['--user', '--no-pager', '-o', 'cat', '--since', '-6min'], { maxBuffer: 1 << 28 }).stdout.toString()).split('\n'), first = lines.findIndex((l) => l.startsWith('[') && l.slice(1, 24) >= from); if (first < 0) return
  for (const l of lines.slice(first).filter((l) => !/event=input|agent_runtime|catching_up|heartbeat/.test(l)).slice(0, 140)) console.log('      ' + l.slice(12, 260)) }
/** Did the bot's client take the message in, and did the bridge ever hear of it? */
const proof = (id: number) => { const accounts = join(pc.root, 'data/bridge/accounts'), root = join(accounts, readdirSync(accounts)[0]!, 'providers'), dir = join(root, readdirSync(root).find((d) => d.startsWith(kind))!)
  const count = (file: string, sql: string) => { const db = new Database(join(dir, file), { readonly: true }); try { return (db.query(sql).get(id) as any).n } finally { db.close() } }
  try { console.log(`      message ${id}: stored by the client ${count('bot-client.v1.sqlite', 'select count(*) n from messages where message_id = ?')}, waiting to be read ${count('bot-client.v1.sqlite', "select count(*) n from events where instr(event_json, '\"message_id\":' || ?) > 0")}, in the bridge's ledger ${count('v2-ledger.sqlite', 'select count(*) n from v2_inputs where message_id = ?')}`) } catch (e) { console.log('      ' + e) } }
const round = async (i: number, where: string, talk: () => Promise<Talk>) => {
  const wait = process.env.SOAK_WAITS ? Number(process.env.SOAK_WAITS.split(',')[i % process.env.SOAK_WAITS.split(',').length]) : (i % 12) * 400, word = `r${i}${where[0]}${Math.random().toString(36).slice(2, 6)}`
  const restarting = pc.run(["bridge", "restart"], { timeout: 90_000 }); await Bun.sleep(wait)
  const t = await talk(), at = Date.now(), id = await t.say(`@text ${word}`); asked.push({ t, id, word }); let quiet = false
  try { await t.answer(id, new RegExp(word), 30_000, 0) } catch { quiet = true }
  const first = Math.round((Date.now() - at) / 100) / 10
  const shown = quiet ? (await t.answers(id)).map((m) => m.text) : []
  if (quiet && shown.some((text) => explained.test(text ?? ""))) { told.push(`${wait}ms: ${shown.at(-1)?.slice(0, 60)}`); expect((await restarting).code === 0, "restart failed"); return }
  if (quiet) { proof(id); cpSync(join(pc.root, 'data'), join(home, `silent-${where}-${i}`), { recursive: true, filter: (f) => !/runtime|\.sock$/.test(f) }); say('  the chat shows', JSON.stringify((await t.answers(id)).map((m) => m.text)), new Date(at).toISOString().slice(11, 23)); const again = await t.say(`@text again${word}`); let woke = "no"; const second = Date.now(); try { await t.answer(again, new RegExp(`again${word}`), 60_000, 0); woke = `${Math.round((Date.now() - second) / 1000)}s: `; const all = (await t.answers(id)).map((m) => m.text).join(" "); woke += new RegExp(`(^|[^n])${word}`).test(all) ? "both answered" : "only the second answered" } catch { woke = `no, the chat shows ${JSON.stringify((await t.answers(again)).map((m) => m.text?.slice(0, 160)))}` } late.push(`${where} sent ${wait}ms into the restart: silent 30s; after one more message: ${woke}`); say("  silent", late.at(-1)); trace(at) } else took.push(`${wait}ms→${first}s`)
  expect((await restarting).code === 0, "restart failed")
}
if (process.env.SOAK_WHERE !== 'thread') await check(`${rounds} messages in the chat with the bot`, async () => { for (let i = 0; i < rounds; i++) await round(i, "dm", async () => dm); expect(!late.length, JSON.stringify(late)); return `${told.length} explained ${JSON.stringify(told.slice(0, 6))} ${took.join(" ")}`.slice(0, 900) }, 40 * 60_000)
took.length = 0; late.length = 0; told.length = 0
if (process.env.SOAK_WHERE !== 'dm') await check(`${rounds} messages in a new thread`, async () => { for (let i = 0; i < rounds; i++) await round(i, "thread", async () => { const made: any = await owner.client.invokeUncheckedRaw(Method.CREATE_CHAT, { oneofKind: "createChat", createChat: { title: `t${i}`, isPublic: false, participants: [{ userId: BigInt(owner.userId) }, { userId: BigInt(bot) }], agentContext: { botUserId: BigInt(bot), skills: [] } } }); return new Talk(owner, { chatId: Number(made.createChat.chat.id) }, bot) }); expect(!late.length, JSON.stringify(late)); return `${told.length} explained ${JSON.stringify(told.slice(0, 6))} ${took.join(" ")}`.slice(0, 900) }, 40 * 60_000)
await check("nothing answered twice", async () => { const twice: string[] = []; let once = 0; for (const { t, id, word } of asked) { const n = (await t.answers(id)).reduce((k, m) => k + (new RegExp(`(^|\\s)${word}(\\s|$)`).test(m.text ?? "") ? 1 : 0), 0); if (n > 1) twice.push(`${word} ${n}x`); else once += n } expect(!twice.length, JSON.stringify(twice)); return `${once} of ${asked.length} answered exactly once` }, 5 * 60_000)
await pc.off(); const bad = finish(); await down(); process.exit(bad ? 1 : 0)
