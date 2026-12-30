// Picks and default taps, as the apps send them: which model and level does the agent really run afterwards?
// The agents are the real programs; the model behind them is the kit's, which notes what each request asked for.
// SOAK_KINDS=claude,codex,pi,opencode  SOAK_OWN=1: the person set a model and level for each agent.
import { Database } from "bun:sqlite"
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { check, expect, finish, say } from "./check.ts"
import { down, home, modelPort, repo, until, up } from "./stack.ts"
import { Actor, Computer, signIn } from "./people.ts"
import { Talk } from "./talk.ts"
const { Method } = await import(join(repo, "packages/protocol/src/core.ts"))
const kinds = (process.env.SOAK_KINDS ?? process.env.SOAK_AGENT ?? "claude,codex").split(","), own = process.env.SOAK_OWN === "1"
await up()
const account = await signIn("owner-p@example.test"), owner = await Actor.connect(account.token, account.userId), pc = await Computer.create("p"), h = process.env.SOAK_REAL_SERVICE === "1" ? process.env.HOME! : join(pc.root, "home")
const change = (file: string, to: (v: any) => any) => { mkdirSync(join(file, ".."), { recursive: true }); writeFileSync(file, JSON.stringify(to(existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {}))) }
if (own) {
  change(join(h, ".claude/settings.json"), (v) => ({ ...v, model: "sonnet", effortLevel: "low" }))
  const toml = join(h, ".codex/config.toml"); writeFileSync(toml, `model_reasoning_effort = "high"\n${readFileSync(toml, "utf8").replace('model = "gpt-5"', 'model = "gpt-6-sol"')}`)
} else { const toml = join(h, ".codex/config.toml"); writeFileSync(toml, readFileSync(toml, "utf8").replace('model = "gpt-5"\n', "")) }
if (kinds.includes("pi")) { change(join(h, ".pi/agent/models.json"), () => ({ providers: { anthropic: { baseUrl: `http://127.0.0.1:${modelPort}`, apiKey: "sk-ant-soak" } } })); change(join(h, ".pi/agent/settings.json"), () => ({ defaultProvider: "anthropic", defaultModel: "claude-sonnet-5", ...(own ? { defaultThinkingLevel: "low" } : {}) })) }
if (kinds.includes("opencode")) change(join(h, ".config/opencode/opencode.json"), () => ({ providers: { anthropic: { settings: { baseURL: `http://127.0.0.1:${modelPort}/v1`, apiKey: "sk-ant-soak" } } }, model: "anthropic/claude-sonnet-5", ...(own ? { agent: { build: { model: "anthropic/claude-opus-4-8" } } } : {}) }))
const bots: Record<string, number> = {}
type Ran = { model: string; level: string; file: string }
let n = 0
const requests = () => readFileSync(join(home, "model.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l))
const walk = (dir: string): string[] => existsSync(dir) ? readdirSync(dir, { recursive: true, withFileTypes: true }).filter((f) => f.isFile() && f.name.endsWith(".jsonl")).map((f) => join(f.parentPath, f.name)) : []
/** What the agent wrote into its own session file for the answer with this word. */
const written = (kind: string, word: string) => {
  if (kind === "opencode") {
    const db = new Database(join(h, ".local/share/opencode/opencode.db"), { readonly: true })
    try {
      const said = (db.query("select data from session_message where type = 'assistant' and data like ?").all(`%${word}%`) as { data: string }[]).map((m) => JSON.parse(m.data)).find((m) => m.content?.some((c: any) => c.text?.includes(word)))
      return said ? `${said.model.id} ${said.model.variant ?? "default"}` : "no answer"
    } finally { db.close() }
  }
  const dir = { claude: join(h, ".claude/projects"), codex: join(h, ".codex/sessions"), pi: join(h, ".pi/agent/sessions") }[kind]; if (!dir) return "-"
  const file = walk(dir).find((f) => readFileSync(f, "utf8").includes(word)); if (!file) return "no file"
  let model = "?", level = "?"
  for (const line of readFileSync(file, "utf8").split("\n").filter(Boolean)) {
    const v = JSON.parse(line)
    if (kind === "codex" && v.type === "turn_context") { model = v.payload.model; level = v.payload.effort ?? "none" }
    if (kind === "pi" && v.type === "thinking_level_change") level = v.thinkingLevel
    if (kind !== "codex" && (v.message?.role === "assistant") && line.includes(word)) return `${v.message.model} ${kind === "pi" ? level : v.effort ?? v.message.effort ?? "-"}`
  }
  return `${model} ${level}`
}
const ask = async (kind: string, talk: Talk): Promise<Ran> => {
  const word = `w${Math.random().toString(36).slice(2, 7)}n${++n}x`, id = await talk.say(`@text ${word}`), all = await talk.answer(id, new RegExp(word), 90_000, 1_000)
  expect(all.filter((m) => m.text.includes(word)).length === 1, "answered more than once")
  const asked = requests().findLast((r) => (r.tools > 0 || r.api === "codex") && r.last.includes(word)); expect(asked, "the model was not asked")
  // OpenCode's level is a variant; it's in its own records, not in what this model logs.
  if (kind === "opencode") { const file = written(kind, word); return { model: asked.model, level: file.split(" ").at(-1)!, file } }
  return { model: asked.model, level: asked.effort ?? (asked.thinking ? `${asked.thinking} thinking tokens` : "none"), file: written(kind, word) }
}
const context = (kind: string, model?: string, level?: string) => ({ botUserId: BigInt(bots[kind]!), skills: [], configuration: { modelId: model, reasoningEffortId: level } })
const thread = async (kind: string, model?: string, level?: string) => {
  const made: any = await owner.client.invokeUncheckedRaw(Method.CREATE_CHAT, { oneofKind: "createChat", createChat: { title: `p ${++n}`, isPublic: false, participants: [{ userId: BigInt(owner.userId) }, { userId: BigInt(bots[kind]!) }], agentContext: context(kind, model, level) } })
  return new Talk(owner, { chatId: Number(made.createChat.chat.id) }, bots[kind]!)
}
const tap = (kind: string, talk: Talk, model?: string, level?: string) => owner.client.invokeUncheckedRaw(Method.UPDATE_CHAT_INFO, { oneofKind: "updateChatInfo", updateChatInfo: { chatId: BigInt((talk.target as any).chatId), agentContext: context(kind, model, level) } })
const list = async (kind: string) => { const r: any = await owner.client.invokeUncheckedRaw(Method.GET_BOT_CONFIGURATION_CATALOG, { oneofKind: "getBotConfigurationCatalog", getBotConfigurationCatalog: { botUserId: BigInt(bots[kind]!) } }); return r.getBotConfigurationCatalog.catalog?.models as { options: any[]; defaultModelId?: string } | undefined }
await check("sign in and set up", async () => {
  await Bun.sleep(61_000); await pc.login(account.email); const failed: string[] = []
  // Its background server gets a port of its own: the usual one may belong to the OpenCode of whoever uses this computer.
  if (kinds.includes("opencode")) { const r = spawnSync(Bun.which("opencode")!, ["service", "set", "port", String(modelPort + 40)], { env: pc.env, encoding: "utf8" }); expect(r.status === 0, r.stderr) }
  for (const kind of kinds) {
    const before = new Set((await pc.json(["bots", "list"])).bots.map((b: any) => b.id))
    const r = await pc.run(["setup", kind, "--folder", join(pc.root, "project"), "--json"], { timeout: 150_000 }); if (r.code !== 0) { failed.push(`${kind}: ${r.err || r.out}`); continue }
    bots[kind] = Number((await pc.json(["bots", "list"])).bots.find((b: any) => !before.has(b.id)).id)
  }
  expect(!failed.length, failed.join("\n"))
}, 8 * 60_000)
const text = (r: Ran) => `${r.model} ${r.level}`
for (const kind of kinds) {
  if (!bots[kind]) continue
  const steps: string[] = [], wrong: string[] = []
  const step = async (what: string, talk: Talk, want?: string | ((r: Ran) => boolean)) => {
    const ran = await ask(kind, talk), good = want === undefined || (typeof want === "string" ? text(ran) === want : want(ran))
    steps.push(`${good ? "" : "WRONG "}${what}: ${text(ran)}${ran.file === "-" ? "" : ` (file: ${ran.file})`}`); if (!good) wrong.push(`${what}: ${text(ran)}, wanted ${typeof want === "string" ? want : "another"}`)
    return ran
  }
  await check(`${kind}: picks and default taps${own ? ", with its own model and level set" : ""}`, async () => {
    const shown = await until(`${kind}'s models`, async () => { const l = await list(kind); return l?.options.length ? l : undefined }, 60_000)
    say(kind, "default row:", shown.defaultModelId, shown.options.find((o) => o.id === shown.defaultModelId)?.defaultReasoningEffortId ?? "(no level)", "| list:", shown.options.map((o) => `${o.id}[${o.reasoningEffortIds.join(",")}]${o.defaultReasoningEffortId ? `=${o.defaultReasoningEffortId}` : ""}`).join(" ").slice(0, 900))
    const plain = await thread(kind), usual = await step("nothing picked", plain), mine = text(usual)
    const other = process.env[`SOAK_OTHER_${kind.toUpperCase()}`] ?? shown.options.find((o) => o.id !== shown.defaultModelId && !o.id.includes("default") && o.reasoningEffortIds.includes("high") && !usual.model.includes(o.id.split("/").at(-1)))!.id
    const picked = await thread(kind, other), alone = await step(`new thread on ${other}`, picked, (r) => r.model !== usual.model)
    await tap(kind, picked, other, "high"); await step("its level high", picked, (r) => r.model === alone.model && (/high/.test(r.level) || /high$/.test(r.file)))
    await tap(kind, picked, other); await step("its level default", picked, text(alone))
    await tap(kind, picked, other, "high"); await step("high again", picked)
    await tap(kind, picked); await step("both default", picked, mine)
    await tap(kind, picked, undefined, "high"); await step("only a level", picked, (r) => r.model === usual.model && (/high/.test(r.level) || /high$/.test(r.file)))
    await tap(kind, picked); await step("level default", picked, mine)
    await tap(kind, picked, other, "high"); await step("picked again", picked, (r) => r.model === alone.model)
    expect((await pc.run(["bridge", "restart"], { timeout: 90_000 })).code === 0, "restart failed"); await Bun.sleep(4_000)
    await step("after a restart", picked, (r) => r.model === alone.model)
    expect((await pc.run(["bridge", "restart"], { timeout: 90_000 })).code === 0, "restart failed"); await Bun.sleep(4_000)
    await tap(kind, picked); await step("default after a second restart", picked, mine)
    await step("the first thread", plain, mine); await step("a new thread", await thread(kind), mine)
    const after = await list(kind); if (after?.defaultModelId !== shown.defaultModelId) wrong.push(`the default row went from ${shown.defaultModelId} to ${after?.defaultModelId}`)
    writeFileSync(join(home, `picks-${kind}${own ? "-own" : ""}.txt`), steps.join("\n") + "\n"); for (const s of steps) say("  ", s)
    expect(!wrong.length, wrong.join("; "))
  }, 12 * 60_000)
}
// A model the agent has never heard of: whatever it says, "didn't take" may only show when the last model really answered.
for (const kind of kinds) if (bots[kind]) await check(`${kind}: a model it doesn't know, then the default`, async () => {
  const t = await thread(kind), usual = text(await ask(kind, t)), odd = /pi|opencode/.test(kind) ? "anthropic/soak-unlisted" : "soak-unlisted"; await tap(kind, t, odd)
  const word = `w${Math.random().toString(36).slice(2, 7)}n${++n}x`, id = await t.say(`@text ${word}`); await Bun.sleep(25_000); const a = (await t.answers(id)).map((m) => m.text), asked = requests().findLast((r) => r.last.includes(word))
  say(`  asked for: ${asked?.model ?? "nothing"}; the chat shows: ${JSON.stringify(a).slice(0, 500)}`); expect(a.length, "silence"); expect(!a.some((x) => /didn't take/.test(x)) || asked?.model === usual.split(" ")[0], "says the last model answers, but it didn't")
  await tap(kind, t); const back = text(await ask(kind, t)); expect(back === usual, `after the default: ${back}, wanted ${usual}`); return `back on ${back}`
}, 4 * 60_000)
await pc.off()
if (kinds.includes("opencode")) spawnSync(Bun.which("opencode")!, ["service", "stop"], { env: pc.env })
const bad = finish(); await down(); process.exit(bad ? 1 : 0)
