// A permission mode picked for a thread: does the next message really run in it? With the real agents, while their models
// can't be read, while they refuse the mode, and after a model is picked in Claude Code's plan mode.
// Which mode ran comes from the agent's own session file. SOAK_KINDS=claude,codex
import { chmodSync, existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { check, expect, finish, say } from "./check.ts"
import { down, home, repo, until, up } from "./stack.ts"
import { Actor, Computer, signIn } from "./people.ts"
import { Talk } from "./talk.ts"
const { Method } = await import(join(repo, "packages/protocol/src/core.ts"))
const kinds = (process.env.SOAK_KINDS ?? process.env.SOAK_AGENT ?? "claude,codex").split(",")
await up()
const account = await signIn("owner-m@example.test"), owner = await Actor.connect(account.token, account.userId), pc = await Computer.create("m"), h = process.env.SOAK_REAL_SERVICE === "1" ? process.env.HOME! : join(pc.root, "home")
const toml = join(h, ".codex/config.toml"); writeFileSync(toml, readFileSync(toml, "utf8").replace('model = "gpt-5"\n', ""))
for (const kind of ["claude", "codex"]) {
  const file = join(pc.root, "bin", kind), kept = existsSync(file) ? readFileSync(file, "utf8") : `#!/bin/sh\nexec ${Bun.which(kind)} "$@"\n`
  writeFileSync(file, kept.replace(/exec (\S+) "\$@"/, `exec ${process.execPath} ${join(import.meta.dir, "between.ts")} ${kind} $1 "${pc.root}" "$@"`)); chmodSync(file, 0o755)
}
const flag = (name: string, on: boolean) => on ? writeFileSync(join(pc.root, name), "") : rmSync(join(pc.root, name), { force: true })
const seen = () => existsSync(join(pc.root, "modes.jsonl")) ? readFileSync(join(pc.root, "modes.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []
const requests = () => readFileSync(join(home, "model.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l))
const bots: Record<string, number> = {}; let n = 0
const files = (dir: string): string[] => existsSync(dir) ? readdirSync(dir, { recursive: true, withFileTypes: true }).filter((f) => f.isFile() && f.name.endsWith(".jsonl")).map((f) => join(f.parentPath, f.name)) : []
/** The mode the turn with this word ran in, as the agent wrote it down. */
const ran = (kind: string, word: string) => {
  const file = files(join(h, kind === "claude" ? ".claude/projects" : ".codex/sessions")).find((f) => readFileSync(f, "utf8").includes(word)); if (!file) return "no file"
  let mode = "not noted"
  for (const line of readFileSync(file, "utf8").split("\n").filter(Boolean)) {
    const v = JSON.parse(line)
    if (kind === "codex" && v.type === "turn_context") { const p = v.payload; mode = `${p.active_permission_profile?.id ?? p.permission_profile?.type ?? p.sandbox_policy?.type}/${p.approval_policy}/${p.approvals_reviewer ?? "-"}` }
    if (kind === "claude" && v.permissionMode) mode = v.permissionMode
    if (line.includes(word) && (kind === "codex" ? /user/.test(line) : v.type === "user")) return kind === "claude" ? v.permissionMode ?? mode : mode
  }
  return mode
}
/** Whether Codex ran the turn with this word in plan mode. */
const planned = (word: string) => {
  const file = files(join(h, ".codex/sessions")).find((f) => readFileSync(f, "utf8").includes(word)); let plan = false; if (!file) return false
  for (const line of readFileSync(file, "utf8").split("\n").filter(Boolean)) { const v = JSON.parse(line); if (v.type === "turn_context") plan = v.payload.collaboration_mode?.mode === "plan"; if (line.includes(word) && /user/.test(line)) return plan }
  return false
}
const word = () => `w${Math.random().toString(36).slice(2, 7)}n${++n}x`
const ask = async (kind: string, talk: Talk) => {
  const w = word(), id = await talk.say(`@text ${w}`); let all = await talk.answer(id, (m) => m.text.includes(w) || /was not sent/.test(m.text), 90_000, 1_000)
  const asked = requests().some((r) => r.last.includes(w)); await Bun.sleep(500)
  return { asked, mode: asked ? ran(kind, w) : "not run", said: all.map((m) => m.text) }
}
const context = (kind: string, model?: string) => ({ botUserId: BigInt(bots[kind]!), skills: [], configuration: { modelId: model, reasoningEffortId: undefined } })
const thread = async (kind: string, model?: string) => {
  const made: any = await owner.client.invokeUncheckedRaw(Method.CREATE_CHAT, { oneofKind: "createChat", createChat: { title: `m ${++n}`, isPublic: false, participants: [{ userId: BigInt(owner.userId) }, { userId: BigInt(bots[kind]!) }], agentContext: context(kind, model) } })
  return new Talk(owner, { chatId: Number(made.createChat.chat.id) }, bots[kind]!)
}
const tap = (kind: string, talk: Talk, model?: string) => owner.client.invokeUncheckedRaw(Method.UPDATE_CHAT_INFO, { oneofKind: "updateChatInfo", updateChatInfo: { chatId: BigInt((talk.target as any).chatId), agentContext: context(kind, model) } })
const command = async (talk: Talk, text: string) => { const id = await talk.say(text); return (await talk.answer(id, /./, 60_000, 1_000)).map((m) => m.text).join(" | ") }
const list = async (kind: string) => { const r: any = await owner.client.invokeUncheckedRaw(Method.GET_BOT_CONFIGURATION_CATALOG, { oneofKind: "getBotConfigurationCatalog", getBotConfigurationCatalog: { botUserId: BigInt(bots[kind]!) } }); return r.getBotConfigurationCatalog.catalog?.models as { options: any[]; defaultModelId?: string } | undefined }
await check("sign in and set up", async () => {
  await Bun.sleep(61_000); await pc.login(account.email)
  for (const kind of kinds) {
    const before = new Set((await pc.json(["bots", "list"])).bots.map((b: any) => b.id)), r = await pc.run(["setup", kind, "--folder", join(pc.root, "project"), "--json"], { timeout: 150_000 }); expect(r.code === 0, `${kind}: ${r.err || r.out}`)
    bots[kind] = Number((await pc.json(["bots", "list"])).bots.find((b: any) => !before.has(b.id)).id)
  }
}, 8 * 60_000)
const [stricter, strictest, same] = [{ claude: "acceptEdits", codex: "auto" }, { claude: "manual", codex: ":read-only" }, { claude: /^(manual|default)$/, codex: /read-only/ }] as Record<string, any>[]
for (const kind of kinds) if (bots[kind]) {
  const shown = await until(`${kind}'s models`, async () => { const l = await list(kind); return l?.options.length ? l : undefined }, 60_000)
  const other = shown.options.find((o) => o.id !== shown.defaultModelId && !o.id.includes("default"))!.id, talk = await thread(kind, other); let full = "", first = ""
  await check(`${kind}: a mode picked while the models can't be read`, async () => {
    full = (await ask(kind, talk)).mode; flag("no-list", true); await tap(kind, talk)
    const told = await command(talk, `/permissions ${stricter![kind]}`), then = await ask(kind, talk); flag("no-list", false); first = then.mode
    say(`  before: ${full}; the pick: ${told}; the message ran: ${then.mode}; the chat: ${JSON.stringify(then.said).slice(0, 400)}`); say("  ", JSON.stringify(seen()))
    expect(then.asked && then.mode !== full, `ran in ${then.mode}, the mode before the pick`); return `${full} → ${then.mode}`
  }, 6 * 60_000)
  await check(`${kind}: a mode the agent refuses, then takes`, async () => {
    flag("no-mode", true); const told = await command(talk, `/permissions ${strictest![kind]}`), during = await ask(kind, talk); flag("no-mode", false); const after = await ask(kind, talk)
    say(`  the pick: ${told}; the message ran: ${during.mode}; the chat: ${JSON.stringify(during.said).slice(0, 400)}; after: ${after.mode}`); say("  ", JSON.stringify(seen()))
    expect(!during.asked, `the message ran in ${during.mode}`); expect(during.said.some((t) => /was not sent/.test(t)), "the chat doesn't say so")
    expect(same![kind].test(after.mode), `then ran in ${after.mode}`); return `not run, then ${after.mode}`
  }, 6 * 60_000)
  if (kind === "claude") await check(`${kind}: a model picked in plan mode`, async () => {
    const t = await thread(kind); await ask(kind, t); const told = await command(t, "/plan"), plan = await ask(kind, t); await tap(kind, t, other); const after = await ask(kind, t)
    say(`  /plan: ${told}; ran: ${plan.mode}; after a model pick: ${after.mode}`); expect(plan.mode === "plan" && after.mode === "plan", `plan mode: ${plan.mode}, after a model pick: ${after.mode}`); return after.mode
  }, 6 * 60_000)
  if (kind === "claude") await check(`${kind}: plan mode after /release and a restart, until another mode is picked`, async () => {
    const t = await thread(kind); await ask(kind, t); const told = await command(t, "/plan"), modes = [(await ask(kind, t)).mode]
    await command(t, "/release"); modes.push((await ask(kind, t)).mode)
    const r = await pc.run(["bridge", "restart"], { timeout: 150_000 }); expect(r.code === 0, (r.err || r.out).slice(0, 300)); await Bun.sleep(5_000); modes.push((await ask(kind, t)).mode, (await ask(kind, t)).mode)
    await command(t, "/release"); await command(t, `/permissions ${stricter![kind]}`); const picked = [(await ask(kind, t)).mode]; await command(t, "/release"); picked.push((await ask(kind, t)).mode)
    say(`  /plan: ${told}; ran: ${modes.join(", ")}; after another pick: ${picked.join(", ")}`)
    expect(modes.every((m) => m === "plan"), `in plan mode it ran in ${modes.join(", ")}`); expect(picked.every((m) => m === stricter![kind]), `after another pick it ran in ${picked.join(", ")}`); return `${modes.length} of ${modes.length} in plan mode`
  }, 8 * 60_000)
  if (kind === "codex") for (const [what, pick] of [["a mode", `/permissions ${strictest![kind]}`], ["plan mode", "/plan"]] as const) await check(`${kind}: a message after ${what} was picked during an answer`, async () => {
    const t = await thread(kind); await command(t, `/permissions ${stricter![kind]}`); const before = (await ask(kind, t)).mode; await t.say(`@slow 200\nbusy ${++n}`); await Bun.sleep(5_000)
    const told = await command(t, pick), w = word(), id = await t.say(`@text ${w}`), all = await t.answer(id, (m) => m.text.includes(w), 90_000, 1_000), mode = ran(kind, w), plan = planned(w)
    say(`  before: ${before}; the pick: ${told}; the message ran: ${mode}, plan mode ${plan}; the chat: ${JSON.stringify(all.map((m) => m.text)).slice(0, 400)}`)
    expect(!same![kind].test(before), `it started in ${before} already, so this shows nothing`)
    expect(what === "a mode" ? same![kind].test(mode) : plan, `ran in ${mode}, plan mode ${plan}`); return `${before} → ${mode}${plan ? ", plan mode" : ""}`
  }, 6 * 60_000)
}
await pc.off(); const bad = finish(); await down(); process.exit(bad ? 1 : 0)
