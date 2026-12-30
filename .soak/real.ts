// A short round with the real Claude Code and its real model, on the person's own sign-in: only the agent's process uses that home.
// One thread, so that one session is open at a time. Costs a few short turns. Never in CI, never with a real service.
import { spawnSync } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { check, expect, finish, say } from "./check.ts"
import { down, repo, until, up } from "./stack.ts"
import { Actor, Computer, signIn } from "./people.ts"
import { Talk } from "./talk.ts"
if (process.env.SOAK_REAL_SERVICE === "1" || process.env.CI) throw new Error("only by hand on a person's own computer")
const { Method } = await import(join(repo, "packages/protocol/src/core.ts"))
await up()
const account = await signIn("owner-r@example.test"), owner = await Actor.connect(account.token, account.userId), pc = await Computer.create("r"), project = join(pc.root, "project")
const claude = Bun.which("claude")!, me = homedir(), folder = realpath(project).replace(/[^A-Za-z0-9]/g, "-"), mine = join(me, ".claude/projects", folder), h = join(pc.root, "home")
function realpath(p: string) { return spawnSync("realpath", [p], { encoding: "utf8" }).stdout.trim() }
const clean = `for v in $(env | cut -d= -f1 | grep -E '^(ANTHROPIC|CLAUDE)'); do unset "$v"; done\nexport HOME='${me}'\n`
writeFileSync(join(pc.root, "bin/claude"), `#!/bin/bash\n${clean}exec ${claude} "$@"\n`); chmodSync(join(pc.root, "bin/claude"), 0o755)
// The bridge reads this one project's sessions, and none of the person's others.
mkdirSync(mine, { recursive: true }); mkdirSync(join(h, ".claude/projects"), { recursive: true }); rmSync(join(h, ".claude/projects", folder), { force: true }); symlinkSync(mine, join(h, ".claude/projects", folder))
const signedIn = () => { const r = spawnSync("/bin/bash", ["-c", `${clean}${claude} auth status`], { encoding: "utf8", timeout: 60_000 }); try { return JSON.parse(r.stdout).loggedIn === true } catch { return false } }
if (!signedIn()) { say("not signed in: nothing was run"); await pc.off(); await down(); process.exit(1) }
/** Real agent processes of this computer right now. */
const running = () => { const all = spawnSync("ps", ["-axww", "-o", "pid=,ppid=,args="], { encoding: "utf8" }).stdout.split("\n").map((l) => l.trim().split(/\s+/)); const own = new Set(all.filter((l) => l.join(" ").includes(`${pc.root}/`) && / bridge run /.test(l.join(" "))).map((l) => l[0])); return all.filter((l) => own.has(l[1]!) && l.slice(2).join(" ").includes("claude")).length }
let most = 0; const watch = setInterval(() => (most = Math.max(most, running())), 2_000)
let bot = 0, talk!: Talk, chat = 0
const newest = () => readdirSync(mine).filter((f) => f.endsWith(".jsonl")).map((f) => join(mine, f)).sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0]
/** The mode and model of the last turn, as Claude Code wrote them down. */
const last = () => { let mode = "", model = ""; const f = newest(); if (f) for (const l of readFileSync(f, "utf8").split("\n").filter(Boolean)) { const v = JSON.parse(l); if (v.permissionMode) mode = v.permissionMode; if (v.type === "assistant" && v.message?.model && !v.message.model.startsWith("<")) model = v.message.model } return { mode, model, file: f?.split("/").at(-1) } }
const ask = async (text: string, match: RegExp, ms = 180_000) => { const id = await talk.say(text), all = await talk.answer(id, match, ms, 2_500); await Bun.sleep(500); return { id, all, text: all.map((m) => m.text).join(" | "), ...last() } }
const command = async (text: string, ms = 60_000) => { const id = await talk.say(text); return (await talk.answer(id, /./, ms, 1_500)).map((m) => m.text).join(" | ") }
const context = (model?: string) => ({ botUserId: BigInt(bot), skills: [], configuration: { modelId: model, reasoningEffortId: undefined } })
const models = async () => { const r: any = await owner.client.invokeUncheckedRaw(Method.GET_BOT_CONFIGURATION_CATALOG, { oneofKind: "getBotConfigurationCatalog", getBotConfigurationCatalog: { botUserId: BigInt(bot) } }); return r.getBotConfigurationCatalog.catalog?.models as { options: any[]; defaultModelId?: string } | undefined }
await check("sign in, set up", async () => {
  await Bun.sleep(61_000); await pc.login(account.email); const r = await pc.run(["setup", "claude", "--folder", project, "--json"], { timeout: 300_000 }); expect(r.code === 0, (r.err || r.out).slice(0, 600))
  bot = (await pc.json(["bots", "list"])).bots.find((b: any) => b.username.toLowerCase().includes("claude")).id; return (await pc.run(["--version"])).out.trim()
}, 600_000)
let small = "", other = ""
await check("the model list", async () => { const l = await until("the models", async () => { const m = await models(); return m?.options.length ? m : undefined }, 120_000, 1_000); const ids = l.options.map((o) => String(o.id)); small = ids.find((i) => /haiku/i.test(i)) ?? ids[0]!; other = ids.find((i) => /sonnet/i.test(i)) ?? ids.find((i) => i !== small)!; return `${ids.join(", ")}; default ${l.defaultModelId}` }, 200_000)
await check("a new thread on a picked model", async () => {
  const made: any = await owner.client.invokeUncheckedRaw(Method.CREATE_CHAT, { oneofKind: "createChat", createChat: { title: "real round", isPublic: false, participants: [{ userId: BigInt(owner.userId) }, { userId: BigInt(bot) }], agentContext: context(small) } }); chat = Number(made.createChat.chat.id); talk = new Talk(owner, { chatId: chat }, bot)
  const from = Date.now(), r = await ask("Remember this word: walnut7. Answer with just: noted", /noted/i); const answers = r.all.filter((m) => /noted/i.test(m.text)).length; expect(answers === 1, `${answers} answers`); expect(r.model.includes("haiku") || !/haiku/.test(small), `${small} was picked, ${r.model} answered`); return `${small} → ${r.model}, ${r.mode}, ${Math.round((Date.now() - from) / 1000)} s`
}, 300_000)
await check("another model picked in the same thread", async () => {
  await owner.client.invokeUncheckedRaw(Method.UPDATE_CHAT_INFO, { oneofKind: "updateChatInfo", updateChatInfo: { chatId: BigInt(chat), agentContext: context(other) } }); await Bun.sleep(2_000)
  const r = await ask("Which word did I ask you to remember? Answer with just the word.", /walnut7/i); expect(!/sonnet/.test(other) || r.model.includes("sonnet"), `${other} was picked, ${r.model} answered`); return `${other} → ${r.model}`
}, 300_000)
await check("ask before edits: a card, and it does it once allowed", async () => {
  const told = await command("/permissions manual"), id = await talk.say("Create the file hello.txt with the single word hi in it. Then answer with just: done"), all = await talk.answer(id, (m) => m.buttons.some((b) => /allow|yes|approve/i.test(b.text)), 180_000, 1_500), card = all.find((m) => m.buttons.length)!
  const before = existsSync(join(project, "hello.txt")), mode = last().mode; await talk.press(card, /^(allow|yes|approve)/i); await until("the file", () => existsSync(join(project, "hello.txt")), 120_000, 500); await talk.answer(id, /done/i, 120_000); expect(!before, "the file was there before the card was answered"); expect(/default|manual/.test(mode), `it ran in ${mode}`); return `${told}; ${mode}; "${card.text.slice(0, 80)}" [${card.buttons.map((b) => b.text).join(", ")}]`
}, 400_000)
await check("accept edits: no card", async () => {
  const told = await command("/permissions acceptEdits"), r = await ask("Use your Write tool, not a command, to create the file second.txt with the single word hi in it. Then answer with just: done", /^done/i); expect(existsSync(join(project, "second.txt")), "no file"); expect(r.mode === "acceptEdits", `it ran in ${r.mode}`); expect(!r.all.some((m) => m.buttons.some((b) => /allow/i.test(b.text))), "it asked"); return `${told}; ${r.mode}`
}, 300_000)
await check("/stop during an answer, then the next message", async () => {
  const id = await talk.say("Write a story of about 3000 words about a lighthouse, as plain text, without tools."), said = async () => (await talk.answers(id)).map((m) => m.text).join("\n"); await until("the story", async () => (await said()).length > 600, 120_000, 300)
  const s = await talk.say("/stop"), from = Date.now(); await Bun.sleep(6_000); const a = await said(); await Bun.sleep(8_000); const b = await said(), words = b.split(/\s+/).length
  expect(words < 2_200, `it wrote on to ${words} words`); expect(a.length === b.length, `it was still writing 6 s after /stop: ${a.length}, then ${b.length} letters`); const told = (await talk.answers(s)).map((m) => m.text.slice(0, 80)); const r = await ask("Which word did I ask you to remember? Answer with just the word.", /walnut7/i); return `stopped after ${words} words; said ${JSON.stringify(told.slice(0, 2))}; the next message answered on ${r.model}, ${Math.round((Date.now() - from) / 1000)} s after /stop`
}, 400_000)
await check("a restart of the bridge: it still knows everything, in the same model and mode", async () => {
  const was = last(), r = await pc.run(["bridge", "restart"], { timeout: 200_000 }); expect(r.code === 0, (r.err || r.out).slice(0, 300)); await Bun.sleep(5_000); const a = await ask("Which word did I ask you to remember? Answer with just the word.", /walnut7/i, 240_000); expect(a.model === was.model && a.mode === was.mode, `before ${was.model}/${was.mode}, after ${a.model}/${a.mode}`); return `${a.model}, ${a.mode}`
}, 500_000)
await check("/release", async () => (await command("/release")).slice(0, 160), 100_000)
clearInterval(watch); const failed = finish(); await pc.off(); await Bun.sleep(3_000)
say(`most real agent processes at once: ${most}; still signed in: ${signedIn()}; sessions of this round: ${mine}`)
await down(); process.exit(failed ? 1 : 0)
