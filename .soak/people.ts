// People and their computers: each computer has its own HOME, data folder and copy of the CLI.
import { spawn, spawnSync } from "node:child_process"
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { home, modelPort, Network, outbox, repo, ring, until } from "./stack.ts"
export const { signIn, Actor, ensureDm, createBot } = await import(join(repo, "scripts/verify/lib/actors.ts"))

export type Ran = { code: number | null; signal: string | null; out: string; err: string; ms: number }
export class Computer {
  readonly root: string; readonly bin: string; readonly env: Record<string, string>
  /** `service`: use this machine's real launchd or systemd (test machines only). */
  static async create(name: string, cli = process.env.SOAK_CLI!) {
    // The port stays the same when the stack starts again: the bridge saved it.
    const saved = join(home, name, "port")
    const network = await new Network().start(existsSync(saved) ? Number(readFileSync(saved, "utf8")) : 0)
    const computer = new Computer(name, cli, network)
    writeFileSync(saved, String(network.port))
    const quoted = Object.entries(computer.env).map(([k, v]) => `export ${k}='${v}'`).join("\n")
    writeFileSync(join(computer.root, "inline"), `#!/bin/bash\n# inline as the person at this computer runs it\nfor v in $(env | cut -d= -f1 | grep -E '^(INLINE_|CLAUDE|ANTHROPIC|CODEX)'); do unset "$v" 2>/dev/null; done\n${quoted}\nexec ${computer.bin} "$@"\n`, { mode: 0o755 })
    return computer
  }
  constructor(readonly name: string, cli: string, readonly network: Network, readonly service = process.env.SOAK_REAL_SERVICE === "1") {
    this.root = join(home, name)
    // A real service runs with the machine's own HOME, so on test machines the person lives there.
    const h = service ? process.env.HOME! : join(this.root, "home")
    for (const d of [h, join(this.root, "data"), join(this.root, "bin"), join(this.root, "project"), join(this.root, "tmp"), join(h, ".claude"), join(h, ".codex")]) mkdirSync(d, { recursive: true })
    this.bin = join(this.root, "bin", "inline")
    if (!existsSync(this.bin)) { copyFileSync(cli, this.bin); chmodSync(this.bin, 0o755) }
    const model = `http://127.0.0.1:${modelPort}`
    writeFileSync(join(h, ".claude/settings.json"), JSON.stringify({ env: { ANTHROPIC_BASE_URL: model, ANTHROPIC_API_KEY: "sk-ant-soak", DISABLE_AUTOUPDATER: "1", DISABLE_TELEMETRY: "1", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" } }))
    writeFileSync(join(h, ".codex/auth.json"), JSON.stringify({ OPENAI_API_KEY: "sk-soak" }))
    writeFileSync(join(h, ".codex/config.toml"), `model_provider = "soak"\nmodel = "gpt-5"\napproval_policy = "on-request"\nsandbox_mode = "read-only"\ncheck_for_update_on_startup = false\n\n[model_providers.soak]\nname = "Soak"\nbase_url = "${model}/v1"\nwire_api = "responses"\nrequires_openai_auth = false\nsupports_websockets = false\n\n[analytics]\nenabled = false\n\n[feedback]\nenabled = false\n`)
    if (service) {
      // Services don't see the shell's settings: no crash reports to the real project, no self-update, the test server's key.
      for (const [k, v] of [["INLINE_CLI_TELEMETRY", "off"], ["INLINE_DISABLE_AUTOUPDATE", "1"], ["INLINE_PROTOCOL_PUBLIC_RING", ring]] as const) {
        const set = process.platform === "darwin" ? spawnSync("launchctl", ["setenv", k, v]) : spawnSync("systemctl", ["--user", "set-environment", `${k}=${v}`])
        if (set.status !== 0) throw new Error(`could not set ${k} for services: ${set.stderr}`)
      }
      mkdirSync(join(h, ".config/systemd/user"), { recursive: true })
    }
    spawnSync("git", ["init", "-q"], { cwd: join(this.root, "project") })
    if (!service) {
      // Its own config folder also means its own keychain entry, so Mo's Claude sign-in is never read.
      const wrapper = join(this.root, "bin", "claude")
      writeFileSync(wrapper, `#!/bin/sh\nexport CLAUDE_CONFIG_DIR="${join(h, ".claude")}"\nexec ${Bun.which("claude")} "$@"\n`); chmodSync(wrapper, 0o755)
    }
    // Setup refuses Codex signed in with an API key since Codex 0.164 (found 2026-12-23). So that the rest can be tried,
    // this answers the sign-in question with the older words, unless the file "asked-plainly" is there.
    const codex = join(this.root, "bin", "codex")
    writeFileSync(codex, `#!/bin/sh\nif [ "$1 $2" = "login status" ] && [ ! -e "${join(this.root, "asked-plainly")}" ]; then echo "Logged in using ChatGPT"; exit 0; fi\nexec ${Bun.which("codex")} "$@"\n`); chmodSync(codex, 0o755)
    const shim = join(import.meta.dir, "shim")
    this.env = {
      PATH: [join(this.root, "bin"), ...(service ? [] : [shim]), process.env.PATH].join(":"), HOME: h, TMPDIR: join(this.root, "tmp"), LANG: "en_US.UTF-8", USER: process.env.USER ?? "soak",
      INLINE_DATA_DIR: join(this.root, "data"), INLINE_API_BASE_URL: `http://127.0.0.1:${network.port}/v1`, INLINE_REALTIME_URL: `ws://127.0.0.1:${network.port}/realtime`,
      INLINE_PROTOCOL_PUBLIC_RING: ring, INLINE_CLI_TELEMETRY: "off", INLINE_DISABLE_AUTOUPDATE: "1", SOAK_SHIM_DIR: join(this.root, "launchd"),
      ANTHROPIC_BASE_URL: model, ANTHROPIC_API_KEY: "sk-ant-soak",
      ...(service ? { INLINE_BRIDGE_SYSTEMD_USER_DIR: join(h, ".config/systemd/user"), INLINE_BRIDGE_LAUNCH_AGENT_DIR: join(h, "Library/LaunchAgents") } : {}),
      ...(service && process.env.XDG_RUNTIME_DIR ? { XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR, DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS ?? "" } : {}),
    }
  }
  run(args: string[], { input, timeout = 60_000, env = {}, cwd }: { input?: string; timeout?: number; env?: Record<string, string>; cwd?: string } = {}): Promise<Ran> {
    const started = performance.now()
    return new Promise((done) => {
      const child = spawn(this.bin, args, { cwd: cwd ?? join(this.root, "project"), env: { ...this.env, ...env }, stdio: ["pipe", "pipe", "pipe"] })
      let out = "", err = "", late = false
      child.stdout.on("data", (d) => (out += d)); child.stderr.on("data", (d) => (err += d))
      child.stdin.on("error", () => {}); child.stdin.end(input ?? "")
      const timer = setTimeout(() => { late = true; child.kill("SIGKILL") }, timeout)
      child.on("close", (code, signal) => { clearTimeout(timer); done({ code, signal: late ? "TIMEOUT" : signal, out, err, ms: performance.now() - started }) })
    })
  }
  async json(args: string[], options = {}): Promise<any> {
    const r = await this.run([...args, "--json"], options)
    if (r.code !== 0) throw new Error(`inline ${args.join(" ")} → ${r.code ?? r.signal}: ${(r.err || r.out).slice(0, 800)}`)
    return JSON.parse(r.out)
  }
  /** Stops this computer's background bridge for good. */
  async off() { await this.run(["bridge", "stop"], { timeout: 45_000 }) }
  /** Signs in with the emailed code, as a person does. */
  async login(email: string) {
    const sent = await this.run(["login", "--email", email, "--send-code", "--json"])
    if (sent.code !== 0) throw new Error(`send code: ${sent.err || sent.out}`)
    const file = join(outbox, "codes", email.toLowerCase().replace(/[^a-z0-9@._+-]/g, "_") + ".txt")
    const code = await until(`the code for ${email}`, () => existsSync(file) && readFileSync(file, "utf8").trim())
    const done = await this.run(["login", "--email", email, "--code", code, "--json"])
    if (done.code !== 0) throw new Error(`sign in: ${done.err || done.out}`)
    return done
  }
}
