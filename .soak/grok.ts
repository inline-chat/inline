// Stands in for grok.com's bot socket: two bots that repeat the word they are sent. Every prompt is logged to $GROK_LOG; nothing leaves this Mac.
import { appendFileSync } from "node:fs"
const port = Number(process.env.GROK_PORT), logFile = process.env.GROK_LOG!
type Entry = Record<string, unknown> & { entryVersion: number; clientNonce?: string }
const agents = [{ id: "main-1", name: "Grok One" }, { id: "second-2", name: "Grok Two" }].map((a) => ({ ...a, viewerIsOwner: true, isGroup: false, isRunningTurn: false }))
const books = new Map<string, Entry[]>(agents.map((a) => [a.id, []])), sockets = new Set<any>(); let version = 0, seq = 0
const push = (agentId: string, channel: string, event: object = {}) => { for (const ws of sockets) ws.send(JSON.stringify({ jsonrpc: "2.0", method: "bot.event", params: { agentId, seq: ++seq, channel, event } })) }
const add = (agentId: string, entry: object) => { const e = { ...entry, id: `e${++version}`, entryVersion: version, timestampMs: Date.now() } as Entry; books.get(agentId)!.push(e); push(agentId, "transcript"); return e }
const command = (name: string, args: any): unknown => {
  if (name === "listAgents") return agents
  if (name === "getMainAgent") return { mainAgentId: agents[0]!.id }
  if (name === "getAgentTranscriptTail") return { entries: (books.get(args.id) ?? []).slice(-(args.limit ?? 100)) }
  if (name === "sendPrompt") {
    const repeat = books.get(args.agentId)!.some((e) => e.clientNonce === args.clientNonce)
    appendFileSync(logFile, JSON.stringify({ at: new Date().toISOString(), agent: args.agentId, nonce: args.clientNonce, repeat, prompt: args.prompt }) + "\n")
    // Unknown how the real one treats an ID it has seen: by default it answers again, with GROK_REPEAT=silent it doesn't.
    if (repeat && process.env.GROK_REPEAT === "silent") return { accepted: true }
    add(args.agentId, { kind: "message", role: "user", content: args.prompt, clientNonce: args.clientNonce })
    const word = String(args.prompt).match(/\b[a-z]+\d+[a-z]\w*\b/g)?.at(-1) ?? "nothing", turn = crypto.randomUUID()
    push(args.agentId, "hub:turn_started"); setTimeout(() => { add(args.agentId, { kind: "send-message", requestId: turn, message: { type: "text", content: word } }); push(args.agentId, "hub:turn_finished") }, 300)
    return { accepted: true }
  }
  return {}
}
Bun.serve({ port, hostname: "127.0.0.1", idleTimeout: 0, fetch(request, server) { return server.upgrade(request) ? undefined : new Response("ok") }, websocket: { idleTimeout: 0,
  open(ws) { sockets.add(ws) }, close(ws) { sockets.delete(ws) },
  message(ws, data) {
    const m = JSON.parse(String(data)); if (m.kind === "bot_client") return void ws.send(JSON.stringify({ connection_id: crypto.randomUUID(), capabilities: ["agents", "files"] }))
    if (m.id === undefined) return
    ws.send(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: m.method === "bot.command" ? command(m.params.name, m.params.args) : {} }))
  } } } as any)
console.log(`grok on ${port}`)
