// New threads whose first message arrives just as the bridge's connection drops: is each one answered, once?
import { join } from "node:path"
import { readdirSync, writeFileSync } from "node:fs"
import { spawnSync } from "node:child_process"
import { check, expect, finish, say } from "./check.ts"
import { down, repo, up } from "./stack.ts"
import { Actor, Computer, signIn } from "./people.ts"
import { Talk } from "./talk.ts"
const { Method } = await import(join(repo, "packages/protocol/src/core.ts"))
await up()
const kind = process.env.SOAK_AGENT ?? "claude", account = await signIn("owner-ct@example.test"), owner = await Actor.connect(account.token, account.userId), pc = await Computer.create("ct"), spec = process.env.SOAK_ROUNDS ?? "120", rounds = parseInt(spec); let bot = 0
// SOAK_ROUNDS=40r: the bridge also restarts while the connection is gone.
const restarts = spec.endsWith("r")
// SOAK_ROUNDS=240e: only cuts before or while the messages are sent; the log of a cut that lost something is printed.
const early = spec.endsWith("e"), gone: any[] = []; let shown = 0
await check("sign in and set up", async () => { await Bun.sleep(61_000); await pc.login(account.email); const r = await pc.run(["setup", kind, "--folder", join(pc.root, "project"), "--json"], { timeout: 150_000 }); expect(r.code === 0, r.err || r.out); bot = (await pc.json(["bots", "list"])).bots[0].id; if (process.platform === "linux") { const d = join(pc.root, "data/bridge/accounts"); for (const a of readdirSync(d)) writeFileSync(join(d, a, "trace"), ""); expect((await pc.run(["bridge", "restart"])).code === 0, "restart"); await Bun.sleep(5_000) } return (await pc.run(["--version"])).out.trim() })
const count = (a: { text: string }[], word: string) => a.reduce((n, m) => n + m.text.split(word).length - 1, 0)
const seen: Record<string, number> = {}, lost: string[] = [], slow: number[] = []
await check(`${rounds} new threads, the connection cut around the first message${restarts ? ", the bridge restarted meanwhile" : ""}`, async () => {
  // Four at a time: one cut, four threads at different points of their first lookup.
  for (let i = 0; i < rounds; i += 4) {
    const from = Date.now(), wait = early ? (i / 4) % 16 : restarts ? 65 + (i / 4 * 7) % 56 : (i / 4 * 7) % 120, away = restarts ? 6000 : early ? 1500 : i % 8 ? 1500 : 0
    const talks = await Promise.all([0, 1, 2, 3].map(async (k) => { const word = `Z${i + k}Q${Math.random().toString(36).slice(2, 7)}`; const made: any = await owner.client.invokeUncheckedRaw(Method.CREATE_CHAT, { oneofKind: "createChat", createChat: { title: word, isPublic: false, participants: [{ userId: BigInt(owner.userId) }, { userId: BigInt(bot) }], agentContext: { botUserId: BigInt(bot), skills: [] } } }); return { word, t: new Talk(owner, { chatId: Number(made.createChat.chat.id) }, bot) } }))
    const cut = Bun.sleep(wait).then(async () => { if (away) pc.network.mode = "refuse"; pc.network.cut(); const again = restarts ? Bun.sleep(1500).then(() => pc.run(["bridge", "restart"], { timeout: 120_000 })) : undefined; await Bun.sleep(away); pc.network.mode = "up"; const r = await again; if (r && r.code !== 0) say(`  restart: ${(r.err || r.out).slice(0, 200)}`) })
    const asked = await Promise.all(talks.map(async (x, k) => { await Bun.sleep(k * 12); return { ...x, id: await x.t.say(`@text ${x.word}`), at: Date.now() } })); await cut
    const got = await Promise.all(asked.map(async ({ t, word, id, at }) => { try { await t.answer(id, new RegExp(word), early ? 25_000 : 100_000, 0); return (Date.now() - at) / 1000 } catch { return -1 } }))
    await Bun.sleep(1500)
    for (const [k, x] of asked.entries()) { const a = await x.t.answers(x.id), n = count(a, x.word), what = got[k]! < 0 ? (a.length ? `no answer, chat shows: ${a.map((m) => m.text.slice(0, 90)).join(" | ")}` : "no answer, nothing in the chat") : n === 1 ? "answered once" : `answered ${n} times`; seen[what] = (seen[what] ?? 0) + 1; if (what !== "answered once") { lost.push(x.word); gone.push(x); say(`  cut after ${wait} ms, away ${away} ms, thread ${k}: ${what}`) } else slow.push(got[k]!) }
    if (got.some((g) => g < 0) && shown++ < 3) {
      const at = (ms: number) => new Date(ms).toISOString().slice(0, 19).replace("T", " ") + " UTC"
      console.log(`LOG chats ${asked.map((x) => `${(x.t.target as any).chatId}:${x.id}@${new Date(x.at).toISOString().slice(11, 23)}`).join(" ")}; made from ${new Date(from).toISOString().slice(11, 23)}`)
      const per: Record<string, string[]> = {}; for (const w of pc.network.wire) if (w.at > from - 3000) (per[w.number] ??= []).push(`${new Date(w.at).toISOString().slice(17, 23)}${w.up ? ">" : "<"}${w.bytes}`)
      for (const [k, v] of Object.entries(per)) console.log(`LOG wire ${k}: ${v.slice(0, 60).join(" ")}`)
      for (const l of spawnSync("journalctl", ["--user", "--no-pager", "-o", "cat", "--since", at(from - 3000), "--until", at(Date.now())], { maxBuffer: 1 << 28 }).stdout.toString().split("\n").filter((l) => !/event=item|progress_grew|session_update|render=progress|heartbeat/.test(l)).slice(0, 900)) console.log("LOG | " + l.slice(0, 300))
    }
  }
  for (const x of gone) say(`  thread ${(x.t.target as any).chatId}, looked at again at the end: ${count(await x.t.answers(x.id), x.word)} answer(s)`)
  slow.sort((a, b) => a - b); const note = `${JSON.stringify(seen)}; answered after ${slow[slow.length >> 1]?.toFixed(1)}s, slowest ${slow.at(-1)?.toFixed(1)}s`
  expect(!lost.length, note); return note
}, 100 * 60_000)
if (process.platform === "linux") say("held:", spawnSync("bash", ["-c", "journalctl --user --no-pager -o cat | grep -c ' held: '"]).stdout.toString().trim())
await pc.off(); const bad = finish(); await down(); process.exit(bad ? 1 : 0)
