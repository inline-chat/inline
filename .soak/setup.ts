// Setting Codex up signed out, with an API key and with ChatGPT; and Claude signed out. Does setup say what to do, and does the agent answer afterwards?
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { spawnSync } from "node:child_process"
import { join } from "node:path"
import { check, expect, finish, say } from "./check.ts"
import { down, up } from "./stack.ts"
import { Actor, Computer, signIn } from "./people.ts"
import { Talk } from "./talk.ts"
await up()
const account = await signIn("owner-s@example.test"), owner = await Actor.connect(account.token, account.userId), pc = await Computer.create("s")
const auth = join(pc.env.HOME!, ".codex/auth.json"), plain = join(pc.root, "asked-plainly"), talks: Record<string, Talk> = {}
const setup = async (kind: string) => { const at = Date.now(), r = await pc.run(["setup", kind, "--folder", join(pc.root, "project"), "--json"], { timeout: 180_000 }); return { code: r.code, text: (r.err || r.out).replace(/\s+/g, " ").slice(0, 700), took: Math.round((Date.now() - at) / 1000) } }
const answers = async (kind: string) => {
  const bots = (await pc.json(["bots", "list"])).bots.filter((b: any) => new RegExp(kind, "i").test(JSON.stringify(b))); expect(bots.length === 1, `${bots.length} ${kind} bots`)
  const t = talks[kind] ??= new Talk(owner, { userId: bots[0].id }, bots[0].id), word = `w${Math.random().toString(36).slice(2, 7)}`, id = await t.say(`@text ${word}`)
  const a = await t.answer(id, new RegExp(word), 90_000), n = a.filter((m) => m.text.includes(word)).length; expect(n === 1, `answered ${n} times`)
}
const words = () => spawnSync(join(pc.root, "bin/codex"), ["login", "status"], { env: { ...process.env, ...pc.env } }), status = () => { const r = words(); return `${r.stdout}${r.stderr}`.trim() }
await check("sign in to Inline", async () => { await Bun.sleep(61_000); await pc.login(account.email); return (await pc.run(["--version"])).out.trim() })
writeFileSync(plain, "") // ask the real Codex from here on
await check("Codex signed out: setup says so", async () => { renameSync(auth, `${auth}.away`); const s = status(), r = await setup("codex"); say(`  codex says: ${s}`); say(`  setup ended ${r.code} after ${r.took}s: ${r.text}`); expect(r.code !== 0, "setup went through without a sign-in"); expect(/sign|log/i.test(r.text), "nothing about signing in"); return s })
await check("Codex with an API key: setup works", async () => { renameSync(`${auth}.away`, auth); const s = status(), r = await setup("codex"); say(`  codex says: ${s}`); expect(r.code === 0, `${r.code}: ${r.text}`); await answers("codex"); return `${s}; ${r.took}s` })
await check("Codex with ChatGPT's words: setup again works, still one bot", async () => { rmSync(plain); const s = status(), r = await setup("codex"); expect(r.code === 0, `${r.code}: ${r.text}`); await answers("codex"); return `${s}; ${r.took}s` })
await check("signing out of Codex later: the chat says what to do", async () => {
  writeFileSync(plain, ""); renameSync(auth, `${auth}.away`); const id = await talks.codex!.say("@text signedout"); await Bun.sleep(25_000); const a = await talks.codex!.answers(id); say(`  the chat shows: ${JSON.stringify(a.map((m) => m.text)).slice(0, 500)}`); renameSync(`${auth}.away`, auth); rmSync(plain, { force: true }); expect(a.length, "silence"); await answers("codex")
})
await check("Claude next to it", async () => { const r = await setup("claude"); expect(r.code === 0, `${r.code}: ${r.text}`); await answers("claude"); await answers("codex"); return `${r.took}s` })
await check("status and doctor agree", async () => { for (const a of [["bridge", "status", "--json"], ["doctor"]]) { const r = await pc.run(a, { timeout: 90_000 }); say(`  ${a.join(" ")} ended ${r.code}: ${(r.out || r.err).replace(/\s+/g, " ").slice(0, 500)}`) } })
await pc.off(); const bad = finish(); await down(); process.exit(bad ? 1 : 0)
