// A fake model for Claude Code (/v1/messages) and Codex (/v1/responses).
// The newest user text decides the reply, one directive per line:
//   @text <words>      reply with these words
//   @run <command>     ask to run a shell command (then "RAN <output>")
//   @plan <words>      Claude Code in plan mode: write the plan file it names, then ask to approve the plan (then "RAN <answer>")
//   @proposed <words>  Codex in plan mode: end the turn with this plan
//   @sleep <ms>        wait before replying     @slow <n>  stream n numbered words, 100 ms apart
//   @fail <status>     HTTP error (once per marker)     @cut  drop the stream half way (once per marker)
//   @big <kb>          a long Markdown answer
// Anything else: "OK <text>". Every request is logged to $MODEL_LOG.
import { appendFileSync } from "node:fs"
const port = Number(process.env.MODEL_PORT ?? 8462)
const logFile = process.env.MODEL_LOG
const enc = new TextEncoder()
const once = new Set<string>()
let served = 0

type Plan = { text?: string; run?: string; delay: number; words: number; status?: number; cut: boolean; marker: string }
const plan = (text: string, result: string | undefined): Plan => {
  const p: Plan = { delay: 0, words: 0, cut: false, marker: text.slice(-400) }
  if (result !== undefined) return { ...p, text: `RAN ${result.slice(0, 300)}` }
  for (const raw of text.split("\n")) {
    const line = raw.trim()
    const [head, ...rest] = line.split(" ")
    const value = rest.join(" ")
    if (head === "</inline-context>") p.text = undefined // earlier messages, not for this turn
    // Messages that waited come in one turn, each in its own line; indented ones are quotes.
    if (head === "@text") p.text = p.text !== undefined && raw.startsWith("@text") ? `${p.text} ${value}` : value
    else if (head === "@run") p.run = value
    else if (head === "@proposed") p.text = `<proposed_plan>\n# Plan\n\n- ${value}\n</proposed_plan>`
    else if (head === "@sleep") p.delay = Number(value)
    else if (head === "@slow") p.words = Number(value)
    else if (head === "@fail") p.status = Number(value)
    else if (head === "@cut") p.cut = true
    else if (head === "@big") p.text = Array.from({ length: Number(value) * 8 }, (_, i) => `${i % 9 === 0 ? `\n\n## Part ${i / 9}\n\n` : ""}- **item ${i}** with \`code\` and [a link](https://example.com/${i}) and some words to fill the line up`).join("\n")
  }
  if (p.text === undefined && !p.run) p.text = p.words ? "" : `OK ${text.trim().split("\n").at(-1)?.slice(0, 200)}`
  if (p.words) p.text = Array.from({ length: p.words }, (_, i) => `w${i + 1}`).join(" ")
  return p
}
// Directives sit in the newest user message; the bridge may put context around it.
const texts = (content: any): string[] => typeof content === "string" ? [content] : (content ?? []).filter((b: any) => ["text", "input_text"].includes(b.type)).map((b: any) => b.text)
const resultText = (c: any): string => typeof c === "string" ? c : Array.isArray(c) ? c.map((b) => b.text ?? "").join(" ") : JSON.stringify(c)

const stream = (p: Plan, start: object[], delta: (t: string) => object[], end: object[], frame: (e: any) => string) =>
  new Response(new ReadableStream({
    async start(c) {
      const send = (e: object) => c.enqueue(enc.encode(frame(e)))
      try {
        if (p.delay) for (let left = p.delay; left > 0; left -= 500) { await Bun.sleep(Math.min(500, left)); c.enqueue(enc.encode(": wait\n\n")) }
        start.forEach(send)
        const pieces = p.words ? p.text!.split(/(?<= )/) : [p.text ?? ""]
        for (const [i, piece] of pieces.entries()) {
          if (p.cut && !once.has(p.marker) && i >= pieces.length / 2) { once.add(p.marker); c.error(new Error("cut")); return }
          if (piece) delta(piece).forEach(send)
          if (p.words) await Bun.sleep(100)
        }
        if (p.cut && !once.has(p.marker)) { once.add(p.marker); c.error(new Error("cut")); return }
        end.forEach(send)
        c.close()
      } catch {} // the agent hung up
    },
  }), { headers: { "content-type": "text/event-stream", "request-id": `req_${served}` } })

const claude = (body: any): Response => {
  const messages = body.messages ?? []
  const last = messages.findLast((m: any) => m.role === "user")
  const result = Array.isArray(last?.content) ? last.content.find((b: any) => b.type === "tool_result") : undefined
  const offered = new Set((body.tools ?? []).map((t: any) => t.name))
  const words = texts(last?.content).join("\n")
  // Text that comes with a tool's result is a new message from the person, unless it is only Claude Code's own reminder.
  const p = plan(offered.size ? words : "@text side", /^@/m.test(words) ? undefined : result && resultText(result.content))
  log({ api: "claude", model: body.model, effort: body.output_config?.effort, thinking: body.thinking?.budget_tokens, more: Object.keys(body).filter((k) => !["model", "messages", "system", "tools", "max_tokens", "stream"].includes(k)), tools: offered.size, turns: messages.length, said: messages.filter((m: any) => m.role === "user").slice(-15).map((m: any) => texts(m.content).join("\n").slice(-1500)), last: texts(last?.content).join("\n").slice(-600), result: result && resultText(result.content).slice(0, 200) })
  if (p.status && !once.has(p.marker)) { once.add(p.marker); return Response.json({ type: "error", error: { type: p.status === 429 ? "rate_limit_error" : "api_error", message: `Fake error ${p.status}` } }, { status: p.status }) }
  if (p.status) p.text = `OK after ${p.status}`
  const id = `msg_${crypto.randomUUID().replaceAll("-", "")}`
  const run = p.run && offered.has("Bash")
  // Claude Code offers the plan tool only on request, and takes it without. The plan: first the file Claude Code asks for, then the question whether to go ahead, each a tool call of this turn.
  const planned = messages.findLastIndex((m: any) => m.role === "user" && /^@plan /m.test(texts(m.content).join("\n"))), since = messages.slice(planned + 1), calls = since.flatMap((m: any) => m.role === "assistant" && Array.isArray(m.content) ? m.content.filter((b: any) => b.type === "tool_use").map((b: any) => b.name) : [])
  const wish = planned >= 0 && !calls.includes("ExitPlanMode") && offered.size && (last === messages[planned] || result) ? /^@plan (.*)$/m.exec(texts(messages[planned].content).join("\n"))![1] : undefined
  const file = wish && !calls.includes("Write") && offered.has("Write") ? /[^\s"'`]+\/plans\/[\w.-]+\.md/.exec(JSON.stringify([body.system, messages]).replaceAll("\\n", " "))?.[0] : undefined
  const tool = wish ? file ? { name: "Write", input: { file_path: file, content: `# Plan\n\n${wish}\n` } } : { name: "ExitPlanMode", input: { plan: `# Plan\n\n${wish}` } } : run ? { name: "Bash", input: { command: p.run, description: "soak" } } : undefined
  const content = tool
    ? { type: "tool_use", id: `toolu_${crypto.randomUUID().replaceAll("-", "")}`, ...tool }
    : { type: "text", text: p.text ?? "" }
  const stop = tool ? "tool_use" : "end_turn"
  if (!body.stream) return Response.json({ id, type: "message", role: "assistant", model: body.model, content: [content], stop_reason: stop, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 5 } })
  const q = tool ? { ...p, text: JSON.stringify((content as any).input), words: 0 } : p
  return stream(q,
    [{ type: "message_start", message: { id, type: "message", role: "assistant", model: body.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } } },
      { type: "content_block_start", index: 0, content_block: tool ? { ...content, input: {} } : { type: "text", text: "" } }],
    (t) => [{ type: "content_block_delta", index: 0, delta: tool ? { type: "input_json_delta", partial_json: t } : { type: "text_delta", text: t } }],
    [{ type: "content_block_stop", index: 0 }, { type: "message_delta", delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 5 } }, { type: "message_stop" }],
    (e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`)
}

const codex = (body: any): Response => {
  const input: any[] = body.input ?? []
  const since = input.slice(input.findLastIndex((i) => i.role === "user") + 1), done = since.findLast((i) => i.type?.endsWith("_output"))
  const result = done && resultText(done.output)
  const users = input.filter((i) => i.role === "user")
  const tail = users.at(-1)
  const names = (body.tools ?? []).flatMap((t: any) => t.tools?.map((s: any) => s.name) ?? [t.name ?? t.type])
  const p = plan(texts(tail?.content).join("\n"), result)
  log({ api: "codex", model: body.model, effort: body.reasoning?.effort, tools: names.length, turns: input.length, said: users.slice(-15).map((u) => texts(u.content).join("\n").slice(-300)), last: texts(tail?.content).join("\n").slice(-600), result: result?.slice(0, 200) })
  if (p.status && !once.has(p.marker)) { once.add(p.marker); return Response.json({ error: { type: "server_error", message: `Fake error ${p.status}` } }, { status: p.status }) }
  if (p.status) p.text = `OK after ${p.status}`
  const id = `resp_${crypto.randomUUID()}`
  const item: any = p.run
    ? { type: "function_call", id: `fc_${crypto.randomUUID()}`, call_id: `call_${crypto.randomUUID()}`, name: "exec_command", arguments: JSON.stringify({ cmd: p.run, sandbox_permissions: "require_escalated", justification: "Soak check" }) }
    : { type: "message", id: `msg_${crypto.randomUUID()}`, role: "assistant", content: [{ type: "output_text", text: p.text ?? "" }] }
  return stream(p.run ? { ...p, text: "", words: 0 } : p,
    [{ type: "response.created", response: { id } }, { type: "response.output_item.added", output_index: 0, item: p.run ? { ...item, arguments: "" } : { ...item, content: [] } }],
    (t) => p.run ? [] : [{ type: "response.output_text.delta", item_id: item.id, output_index: 0, content_index: 0, delta: t }],
    [{ type: "response.output_item.done", output_index: 0, item }, { type: "response.completed", response: { id, usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } } }],
    (e) => `data: ${JSON.stringify(e)}\n\n`)
}
const log = (entry: object) => { served++; if (logFile) appendFileSync(logFile, JSON.stringify({ at: new Date().toISOString(), ...entry, ...(served > 2000 ? { said: undefined } : {}) }) + "\n") }

Bun.serve({ port, hostname: "127.0.0.1", idleTimeout: 0, async fetch(request) {
  const { pathname } = new URL(request.url)
  if (pathname === "/served") return Response.json({ served })
  if (request.method !== "POST") return Response.json({ data: [], object: "list" })
  const body: any = await request.json().catch(() => ({}))
  if (pathname.includes("count_tokens")) return Response.json({ input_tokens: 10 })
  if (pathname.endsWith("/messages")) return claude(body)
  if (pathname.endsWith("/responses")) return codex(body)
  return Response.json({ error: { message: "not found" } }, { status: 404 })
} })
console.log(`model on ${port}`)
