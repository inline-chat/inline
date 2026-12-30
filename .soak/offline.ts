// What stays in the chat when the connection is gone for a while during an answer.
import { join } from "node:path"
import { readdirSync, writeFileSync } from "node:fs"
import { spawnSync } from "node:child_process"
import { check, expect, finish, say } from "./check.ts"
import { down, up } from "./stack.ts"
import { Actor, Computer, signIn } from "./people.ts"
import { Talk } from "./talk.ts"
await up()
const kind = process.env.SOAK_AGENT ?? "claude", account = await signIn("owner-o@example.test"), owner = await Actor.connect(account.token, account.userId), pc = await Computer.create("o")
let dm!: Talk
const count = (a: { text: string }[], t: string) => a.reduce((n, m) => n + m.text.split(t).length - 1, 0)
await check("sign in and set up", async () => { await Bun.sleep(61_000); await pc.login(account.email); const r = await pc.run(["setup", kind, "--folder", join(pc.root, "project"), "--json"], { timeout: 150_000 }); expect(r.code === 0, r.err || r.out); const bot = (await pc.json(["bots", "list"])).bots[0].id; dm = new Talk(owner, { userId: bot }, bot); if (process.env.SOAK_ONLY) { const d = join(pc.root, "data/bridge/accounts"); for (const a of readdirSync(d)) writeFileSync(join(d, a, "trace"), ""); expect((await pc.run(["bridge", "restart"])).code === 0, "restart"); await Bun.sleep(5_000) } return (await pc.run(["--version"])).out.trim() })
for (const [mode, seconds] of [["refuse", 5], ["refuse", 12], ["refuse", 25], ["refuse", 70], ["freeze", 20], ["freeze", 45], ["freeze", 100]] as const) for (const words of [100, 600]) await check(`${mode} ${seconds}s, ${words / 10}s answer`, async () => {
  const said = Date.now(), id = await dm.say(`@slow ${words}\n${Math.random()}`); await Bun.sleep(4_000); pc.network.mode = mode; if (mode === "refuse") pc.network.cut(); await Bun.sleep(seconds * 1000); pc.network.mode = "up"; if (mode === "freeze") pc.network.cut()
  const at = Date.now(); await dm.answer(id, new RegExp(`w${words}\\b`), 200_000); const back = Math.round((Date.now() - at) / 1000); await Bun.sleep(30_000); const a = await dm.answers(id)
  if (process.env.SOAK_ONLY && process.platform === "linux") {
    // Everything from half a minute before the message until just after the network came back.
    const log = spawnSync("journalctl", ["--user", "--no-pager", "-o", "cat", "--since", new Date(said - 35_000).toISOString().slice(0, 19).replace("T", " ") + " UTC", "--until", new Date(at + 70_000).toISOString().slice(0, 19).replace("T", " ") + " UTC"], { maxBuffer: 1 << 28 }).stdout.toString().split("\n").filter((l) => !/event=item|progress_grew|session_update|render=progress|catching_up/.test(l))
    say(`   said ${new Date(said).toISOString().slice(11, 23)}, cut 4 s later, back up ${new Date(at).toISOString().slice(11, 23)}`); for (const l of log.slice(0, 300)) say("   |", l.slice(0, 330))
  }
  const shown = a.map((m) => `#${m.id}${m.edited ? "e" : ""} ${m.text.split("\n")[0]!.slice(0, 40)} … ${m.text.slice(-12)} (${m.text.length})`)
  expect(count(a, "w1 ") === 1 && count(a, `w${words}`) === 1, `${back}s after coming back, and still 30s later: ${JSON.stringify(shown)}`); return `${back}s: ${JSON.stringify(shown)}`
}, 420_000)
await pc.off(); const bad = finish(); await down(); process.exit(bad ? 1 : 0)
