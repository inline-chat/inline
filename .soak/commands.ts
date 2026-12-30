// Every CLI command with ordinary and odd input, as a signed-in person, against the released program.
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { check, expect, finish, say } from "./check.ts"
import { down, home, startServer, stopServer, up } from "./stack.ts"
import { Actor, Computer, signIn, type Ran } from "./people.ts"
await up()
const ana = await signIn("ana@example.test", { firstName: "Ana" }), ben = await signIn("ben@example.test", { firstName: "Ben" })
const benTalks = await Actor.connect(ben.token, ben.userId)
const pc = await Computer.create("a"), dir = join(pc.root, "project")
const bad: object[] = []
const crashed = (r: Ran) => r.signal || r.code === 101 || r.code === null || /panicked at|RUST_BACKTRACE|stack overflow/.test(r.err + r.out)
const hash = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex")
const text = (m: any) => m.message ?? m.text
let last = 0
const send = async (args: string[], options = {}) => { const r = await pc.json(["messages", "send", "-u", String(ben.userId), ...args], options); last = r.message?.id ?? r.messageId ?? r.message_id ?? r.messages?.at(-1)?.id ?? last; return r }
const list = async (n = 5) => (await pc.json(["messages", "list", "-u", String(ben.userId), "-L", String(n)])).messages as any[]
const newest = async () => (await list(1))[0]

await check("sign in", async () => { await Bun.sleep(61_000); await pc.login("ana@example.test"); const me = await pc.json(["me"]); expect(me.id === ana.userId, JSON.stringify(me)) })
await check("a wrong code is refused with a plain reason", async () => { const r = await pc.run(["login", "--email", "ana@example.test", "--code", "000000", "--json"]); expect(r.code !== 0 && !crashed(r), `${r.code}`); expect((await pc.json(["me"])).id === ana.userId, "a wrong code signed the person out"); return (r.err || r.out).slice(0, 300) })
await check("signed out: every kind of command says to sign in", async () => {
  const notes: string[] = []
  for (const args of [["me"], ["chats", "list"], ["messages", "list", "-c", "1"], ["messages", "send", "-c", "1", "-m", "x"], ["bridge", "status"], ["spaces", "list"], ["listen", "--once", "--timeout", "3s"], ["doctor"]]) {
    const r = await pc.run([...args, "--json"], { env: { INLINE_DATA_DIR: join(pc.root, "nobody") }, timeout: 30_000 }); if (crashed(r)) notes.push(`${args.join(" ")} crashed ${r.code} ${r.signal}`)
    say("   signed out", args.join(" "), r.code, (r.err || r.out).replace(/\s+/g, " ").slice(0, 160)) }
  expect(!notes.length, notes.join("; "))
})
let dm = ""
await check("a first message to someone never written to", async () => { const r = await pc.run(["messages", "send", "-u", String(ben.userId), "-m", "hi", "--json"]); const c = await pc.json(["chats", "create-dm", "--user-id", String(ben.userId)]); dm = String(c.chat?.id ?? c.chatId ?? c.id); expect(/^\d+$/.test(dm), JSON.stringify(c).slice(0, 300)); expect(r.code === 0, r.err.replace(/\s+/g, " ").slice(0, 300)) })
// ── what people do ────────────────────────────────────────────────────────────────────────
const words: Record<string, string> = {
  plain: "Hello Ben", unicode: "سلام 👨‍👩‍👧‍👦 ﷽ e\u0301 \u{1F1EE}\u{1F1F7}", "many lines": "a\n\n  b\n\tc\n", markdown: "**b** _i_ `c` [l](https://example.com) | x |", html: "<b>x</b> &amp; <script>", quotes: `"'\`$HOME $(id) \\n %s`, "leading dash": "- not an option",
  "long line": "x".repeat(4000), "10,000 characters": "word ".repeat(2000), "looks like a number": "00012345678901234567890",
}
for (const [name, value] of Object.entries(words)) for (const way of ["argument", "stdin", "file"]) await check(`send exact text (${name}) by ${way}`, async () => {
  const f = join(dir, "t.txt"); if (way === "file") writeFileSync(f, value)
  if (way === "argument") await send(["--plain-text", `--text=${value}`]); else if (way === "stdin") await send(["--plain-text", "--stdin"], { input: value }); else await send(["--plain-text", "--text-file", f])
  const got = text(await newest()); expect(got === value || got === value.trim() || got === value.trimEnd(), `sent ${JSON.stringify(value.slice(0, 80))} (${value.length}), arrived ${JSON.stringify(got?.slice(0, 80))} (${got?.length})`); if (got !== value) return "ends trimmed"
})
await check("empty messages are refused", async () => { const out: string[] = []; for (const v of ["", "   ", "\n"]) { const before = (await newest()).id, r = await pc.run(["messages", "send", "-u", String(ben.userId), `--text=${v}`, "--json"]); expect(!crashed(r), "crash"); out.push(`${JSON.stringify(v)} → ${r.code}`); if ((await newest()).id !== before) out.push("(sent)") } return out.join(", ") })
await check("edit, react, pin, reply, thread, forward, delete", async () => {
  await send(["-m", "first"]); const id = String((await newest()).id), u = ["-u", String(ben.userId)]
  await pc.json(["messages", "edit", ...u, "--message-id", id, "-m", "second"]); expect(text(await newest()) === "second", "edit"); await pc.json(["messages", "add-reaction", ...u, "--message-id", id, "--emoji", "👍"]); await pc.json(["messages", "delete-reaction", ...u, "--message-id", id, "--emoji", "👍"])
  await pc.json(["messages", "pin", ...u, "--message-id", id]); await pc.json(["messages", "unpin", ...u, "--message-id", id]); await send(["-m", "reply", "--reply-to", id]); await pc.json(["messages", "send", "-c", dm, "-m", "in thread", "--thread", id])
  const thread = await pc.json(["messages", "list", "-c", dm, "--thread", id]); expect(thread.messages.some((m: any) => text(m) === "in thread"), "thread reply missing")
  await pc.json(["messages", "forward", "--from-user-id", String(ben.userId), "--message-id", id, "--to-user-id", String(ben.userId)]); await pc.json(["messages", "delete", ...u, "--message-id", id, "--yes"]); expect(!(await list(10)).some((m) => String(m.id) === id), "still there after delete")
})
const files: Record<string, () => string> = {
  "an empty file": () => { const f = join(dir, "empty.txt"); writeFileSync(f, ""); return f }, "one byte": () => { const f = join(dir, "one.bin"); writeFileSync(f, "x"); return f },
  "a name with spaces, emoji and quotes": () => { const f = join(dir, `my "file" 🧿 – résumé.txt`); writeFileSync(f, "content"); return f }, "a 30 MB file": () => { const f = join(dir, "big.bin"); writeFileSync(f, Buffer.alloc(30 << 20, 7)); return f },
  "a text file called .png": () => { const f = join(dir, "fake.png"); writeFileSync(f, "not a picture"); return f }, "a symlink": () => { const f = join(dir, "link.txt"); if (!existsSync(f)) symlinkSync(join(dir, "one.bin"), f); return f },
  "a real picture": () => { const f = join(dir, "dot.png"); writeFileSync(f, Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64")); return f },
}
for (const [name, make] of Object.entries(files)) await check(`attach and download ${name}`, async () => {
  const f = make(), r = await pc.run(["messages", "send", "-u", String(ben.userId), "--attach", f, "--json"], { timeout: 120_000 }); expect(!crashed(r), `crash ${r.err.slice(0, 300)}`)
  if (r.code !== 0) return `refused: ${r.err.replace(/\s+/g, " ").slice(0, 240)}`
  const m = await newest(), out = join(pc.root, "tmp", `got-${m.id}`); mkdirSync(out, { recursive: true }); const d = await pc.run(["messages", "download", "-u", String(ben.userId), "--message-id", String(m.id), "--dir", out, "--json"], { timeout: 120_000 }); expect(d.code === 0, `download: ${d.err.slice(0, 400)}`)
  const got = readdirSync(out); expect(got.length === 1, `files: ${got}`); expect(hash(join(out, got[0]!)) === hash(f), `different content (${got[0]})`); return `saved as ${got[0]}`
})
await check("attach a folder, a missing file and an unreadable place", async () => { const d = join(dir, "folder"); mkdirSync(d, { recursive: true }); writeFileSync(join(d, "x.txt"), "x"); await send(["--attach", d]); const out: string[] = []; for (const f of ["/nope", "/root/secret", "/dev/zero", ""]) { const r = await pc.run(["messages", "send", "-u", String(ben.userId), "--attach", f, "--json"], { timeout: 20_000 }); expect(!crashed(r) && r.code !== 0, `${f}: ${r.code} ${r.signal}`); out.push(`${f}: ${r.err.replace(/\s+/g, " ").slice(0, 120)}`) } return out.join(" | ") })
await check("export formats agree on the number of messages", async () => { const n: Record<string, number> = {}; for (const f of ["json", "jsonl", "markdown", "csv"]) { const o = join(dir, `x.${f}`); const r = await pc.run(["messages", "export", "-u", String(ben.userId), "--format", f, "--output", o]); expect(r.code === 0, `${f}: ${r.err.slice(0, 200)}`); const t = readFileSync(o, "utf8"); n[f] = f === "jsonl" ? t.trim().split("\n").map((l) => JSON.parse(l)).filter((l) => l.message || l.id || l.messageId).length : f === "json" ? (JSON.parse(t).messages ?? JSON.parse(t)).length : t.length } expect(n.json === n.jsonl, JSON.stringify(n)); return JSON.stringify(n) })
await check("search finds what was sent", async () => { const w = `zebra${Date.now()}`; await send(["-m", `a ${w} b`]); const r = await pc.json(["search", w, "-u", String(ben.userId)]); expect(JSON.stringify(r).includes(w), JSON.stringify(r).slice(0, 300)) })
await check("spaces, threads, sidebar, notifications", async () => {
  const c = await pc.json(["chats", "create", "--title", "Soak 🧿", "--participant", String(ben.userId)]); const id = String(c.chat?.id ?? c.id); expect(id !== "undefined", JSON.stringify(c).slice(0, 300))
  for (const a of [["chats", "rename", "--chat-id", id, "--title", "Renamed"], ["chats", "get", "--chat-id", id], ["chats", "participants", "--chat-id", id], ["chats", "mark-unread", "--chat-id", id], ["chats", "mark-read", "--chat-id", id], ["chats", "follow", "--chat-id", id], ["chats", "unfollow", "--chat-id", id], ["chats", "archive", "--chat-id", id], ["chats", "unarchive", "--chat-id", id], ["sidebar", "open", "--chat-id", id], ["sidebar", "pin", "--chat-id", id], ["sidebar", "unpin", "--chat-id", id], ["sidebar", "folder", "create", "--title", "F", "--chat-id", id], ["sidebar", "list"], ["notifications", "get"], ["notifications", "set-chat", "--chat-id", id, "--mode", "mentions"], ["chats", "remove-participant", "--chat-id", id, "--user-id", String(ben.userId)], ["chats", "delete", "--chat-id", id, "--yes"], ["spaces", "list"], ["users", "list"], ["doctor"], ["auth", "sessions"]]) await pc.json(a)
})
await check("bots: create, rename, token, access, delete", async () => { const u = `soak_${Date.now()}_bot`; const b = await pc.json(["bots", "create", "--name", "Soaky", "--username", u]); const id = String(b.bot?.id ?? b.id); for (const a of [["bots", "get"], ["bots", "update", "--name", "New"], ["bots", "reveal-token"], ["bots", "access", "list"], ["bots", "access", "grant", "--user-id", String(ben.userId)], ["bots", "access", "revoke", "--user-id", String(ben.userId)], ["bots", "rotate-token", "--yes"], ["bots", "delete", "--yes"]]) await pc.json([...a, "--bot-user-id", id]) })
// ── listening ─────────────────────────────────────────────────────────────────────────────
const lines = (r: Ran) => r.out.split("\n").filter(Boolean).map((l) => JSON.parse(l))
await check("listen gets each message once, across a lost connection", async () => {
  const running = pc.run(["listen", "-u", String(ben.userId), "--json", "--timeout", "45s", "--name", "soak"], { timeout: 70_000 }); await Bun.sleep(5_000); const sent: string[] = []
  const say1 = async () => { const t = `n${sent.length} ${Math.random()}`; sent.push(t); await benTalks.client.sendMessage({ userId: ana.userId, text: t }) }
  for (let i = 0; i < 5; i++) await say1(); pc.network.cut(); for (let i = 0; i < 5; i++) await say1(); await Bun.sleep(4_000); pc.network.mode = "refuse"; pc.network.cut(); for (let i = 0; i < 5; i++) await say1(); await Bun.sleep(6_000); pc.network.mode = "up"; await Bun.sleep(3_000); for (let i = 0; i < 5; i++) await say1()
  const got = lines(await running).filter((e) => e.type === "message.created").map((e) => e.message.text); const twice = got.filter((t, i) => got.indexOf(t) !== i), lost = sent.filter((t) => !got.includes(t)); expect(!lost.length && !twice.length, `lost ${lost.length} ${JSON.stringify(lost)}, twice ${JSON.stringify(twice)}`); expect(JSON.stringify(got) === JSON.stringify(sent), `order: ${JSON.stringify(got)}`)
  const missed = "while away " + Math.random(); await benTalks.client.sendMessage({ userId: ana.userId, text: missed }); const again = lines(await pc.run(["listen", "-u", String(ben.userId), "--json", "--timeout", "8s", "--name", "soak"], { timeout: 30_000 })).filter((e) => e.type === "message.created").map((e) => e.message.text); expect(again.includes(missed), `not resumed: ${JSON.stringify(again)}`); expect(again.filter((t) => sent.includes(t)).length <= 1, `replayed: ${JSON.stringify(again)}`)
})
await check("a send never lands twice or claims a false result when the connection drops", async () => {
  const out: Record<string, number> = {}
  for (let i = 0; i < 25; i++) { const t = `drop ${i} ${Math.random()}`; const run = pc.run(["messages", "send", "-u", String(ben.userId), "-m", t, "--json"], { timeout: 60_000 }); await Bun.sleep(20 + i * 30); pc.network.cut(); const r = await run; const n = (await benTalks.client, await list(6)).filter((m) => text(m) === t).length; expect(!crashed(r), "crash"); expect(n <= 1, `sent ${n} times`); expect(r.code !== 0 || n === 1, "said sent, but it isn't there"); const k = r.code === 0 ? "sent" : n ? "said failed, but it was sent" : "failed"; if (r.code !== 0) say("   ", k, r.err.replace(/\s+/g, " ").slice(0, 400)); out[k] = (out[k] ?? 0) + 1 }
  return JSON.stringify(out)
}, 400_000)
await check("the server is down: commands end soon with a plain reason", async () => { await stopServer(); const out: string[] = []; try { for (const a of [["me"], ["chats", "list"], ["messages", "send", "-u", String(ben.userId), "-m", "x"], ["listen", "--once", "--timeout", "5s"]]) { const r = await pc.run([...a, "--json"], { timeout: 90_000 }); out.push(`${a[0]} ${a[1] ?? ""}: ${r.code ?? r.signal} in ${Math.round(r.ms / 1000)}s ${r.err.replace(/\s+/g, " ").slice(0, 140)}`); expect(!crashed(r), out.join(" | ")) } } finally { await startServer(); await Bun.sleep(3000) } return out.join(" | ") }, 420_000)
await check("ten at once", async () => { const all = await Promise.all(Array.from({ length: 10 }, (_, i) => pc.run(["messages", "send", "-u", String(ben.userId), "-m", `parallel ${i}`, "--json"]))); expect(all.every((r) => r.code === 0), all.filter((r) => r.code).map((r) => r.err.slice(0, 200)).join(" | ")); const got = (await list(12)).map(text); for (let i = 0; i < 10; i++) expect(got.filter((t) => t === `parallel ${i}`).length === 1, `parallel ${i}`) })
// ── every command, every option, odd values ───────────────────────────────────────────────
const leaves: { path: string[]; args: any[] }[] = []
const walk = async (path: string[]) => { const d = await pc.json(["capabilities", ...path]); const subs = (d.subcommands ?? []).filter((s: any) => s.name !== "help"); for (const s of subs) await walk([...path, s.name]); if (!subs.length) leaves.push({ path, args: d.arguments.filter((a: any) => !["json", "pretty", "compact", "verbose", "version", "help"].includes(a.long ?? a.id)) }) }
await check("the command list is readable", async () => { await walk([]); expect(leaves.length > 100, String(leaves.length)); return `${leaves.length} commands` })
const skip = /^(computer-use|setup|agents setup|login|auth login|logout|auth logout|update|plugin install|skill install|bridge (uninstall|start|stop|restart|refresh|rollback)|sessions open)/
const values = ["", " ", "0", "-1", "1", String(ben.userId), "9223372036854775807", "9223372036854775808", "99999999999999999999999", "1e3", "1.5", "１２", "abc", "🧿", "a\nb", "--", "../../../etc/passwd", "/dev/null", "/", "NaN", "null", "true", "yesterday", "31 February", "-5 days ago", "99999999h", "x".repeat(20_000), "%s%n", "\u202E"]
const limits = { slow: 20_000 }
await check("odd values never crash or hang a command", async () => {
  const jobs: string[][] = []
  for (const l of leaves.filter((l) => !skip.test(l.path.join(" ")))) {
    const need = l.args.filter((a) => a.required), as = (a: any, v: string) => a.long ? [`--${a.long}=${v}`] : [v], sane = (a: any) => a.possibleValues?.[0]?.name ?? a.possibleValues?.[0] ?? (/id/.test(a.id) ? String(ben.userId) : /path|file/.test(a.id) ? join(dir, "t.txt") : "x"), end = /^listen|messages wait/.test(l.path.join(" ")) ? ["--timeout=1s"] : []
    jobs.push([...l.path, ...end], [...l.path, "--no-such-option"], [...l.path, "extra", "words", "🧿"])
    for (const a of l.args.filter((a) => a.maxValues !== 0)) for (const v of values) jobs.push([...l.path, ...end.filter(() => a.long !== "timeout"), ...need.filter((n) => n !== a).flatMap((n) => as(n, sane(n))), ...as(a, v)])
  }
  let next = 0, slow = 0; const codes: Record<string, number> = {}, untold: string[] = []
  await Promise.all(Array.from({ length: 6 }, async () => { for (let job; (job = jobs[next++]);) {
    const r = await pc.run([...job, "--json"], { timeout: limits.slow }); codes[String(r.signal ?? r.code)] = (codes[String(r.signal ?? r.code)] ?? 0) + 1; const shown = job.map((a) => a.length > 80 ? a.slice(0, 60) + `…(${a.length})` : a).join(" ")
    if (crashed(r)) bad.push({ kind: r.signal === "TIMEOUT" ? "hangs" : "crash", job: shown, code: r.code, signal: r.signal, err: r.err.slice(0, 500) })
    else if (r.code !== 0 && !r.err.trim() && !r.out.trim()) untold.push(shown)
    else if (r.code === 0 && r.out.trim()) { try { r.out.trim().split("\n").length > 1 && !/^[\[{"]/.test(r.out.trim()) ? null : JSON.parse(r.out) } catch { try { lines(r) } catch { bad.push({ kind: "not JSON with --json", job: shown, out: r.out.slice(0, 200) }) } } }
    if (/internal error|INTERNAL|panicked/i.test(r.err)) bad.push({ kind: "internal error shown", job: shown, err: r.err.replace(/\s+/g, " ").slice(0, 300) }); if (r.ms > 8_000) slow++
  } }))
  for (const b of bad as any[]) if (/crash|hangs|not JSON/.test(b.kind)) say("   ", b.kind, b.job, b.code ?? b.signal ?? "", (b.err ?? b.out ?? "").replace(/\s+/g, " ").slice(0, 400))
  const said = new Map<string, [number, string]>(); for (const b of bad as any[]) if (/internal/.test(b.kind)) { const k = b.err.replace(/[0-9]+/g, "#").slice(0, 220), had = said.get(k); said.set(k, [(had?.[0] ?? 0) + 1, had?.[1] ?? b.job]) }
  for (const [k, [n, job]] of said) say("    message", n, job, "→", k)
  writeFileSync(join(home, "odd.json"), JSON.stringify({ codes, slow, untold, bad }, null, 1)); const kinds = Object.entries(Object.groupBy(bad as any[], (b) => b.kind)).map(([k, v]) => `${k}: ${v!.length}`)
  expect(!bad.some((b: any) => /crash|hangs/.test(b.kind)), `${jobs.length} runs, codes ${JSON.stringify(codes)}; ${kinds}; first: ${JSON.stringify(bad[0])}`); return `${jobs.length} runs, codes ${JSON.stringify(codes)}, ${slow} slow, ${untold.length} failed without a word; ${kinds}`
}, 3 * 3600_000)
await check("broken pipe, no HOME, read-only folder", async () => { const out: string[] = []; for (const [n, env] of [["no HOME", { HOME: "" }], ["read-only data", { INLINE_DATA_DIR: "/proc/nope" }], ["bad address", { INLINE_API_BASE_URL: "nonsense", INLINE_REALTIME_URL: "nonsense" }], ["odd language", { LANG: "xx_XX", LC_ALL: "C" }]] as const) { const r = await pc.run(["chats", "list", "--json"], { env, timeout: 30_000 }); expect(!crashed(r), `${n}: ${r.err.slice(0, 300)}`); out.push(`${n}: ${r.code} ${r.err.replace(/\s+/g, " ").slice(0, 100)}`) } const p = Bun.spawnSync(["bash", "-c", `"${pc.bin}" chats list --help | head -1; "${pc.bin}" capabilities | head -c 10; echo "$\{PIPESTATUS[@]}"`], { env: pc.env }); out.push(p.stdout.toString().slice(-60), p.stderr.toString().slice(0, 200)); expect(!/panicked/.test(p.stderr.toString()), "panic on a closed pipe"); return out.join(" | ") })
await check("sign out", async () => { const r = await pc.run(["logout", "--json"]); expect(r.code === 0, r.err); const m = await pc.run(["me", "--json"]); expect(m.code !== 0, "still signed in"); const left = readFileSync(join(pc.root, "data/secrets.json"), "utf8"); return `secrets.json is ${left.length} bytes` })
const failed = finish(); await down(); process.exit(failed ? 1 : 0)
