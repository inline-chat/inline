// Proof recorder: every scenario run gets a folder with each step's outcome, evidence files and a
// report.md a reviewer can read without rerunning anything.
import { copyFileSync, mkdirSync, writeFileSync } from "node:fs"
import { basename, join } from "node:path"
import { spawnSync } from "node:child_process"
import { repoRoot, verifyHome } from "./stack.ts"

type Step = { name: string; ok: boolean; ms: number; detail?: unknown; error?: string; evidence: string[] }

const json = (value: unknown) =>
  JSON.stringify(value, (_k, v) => (typeof v === "bigint" ? v.toString() : v instanceof Uint8Array ? `<${v.length} bytes>` : v), 2)

/** A JSON-safe copy of a step's result: live objects (clients, sockets) become their class name. */
const plain = (value: unknown): unknown => {
  const seen = new WeakSet<object>()
  return JSON.parse(JSON.stringify(value, (_k, v) => {
    if (typeof v === "bigint") return v.toString()
    if (v instanceof Uint8Array) return `<${v.length} bytes>`
    if (v && typeof v === "object") {
      const proto = Object.getPrototypeOf(v)
      if (proto !== Object.prototype && proto !== Array.prototype && proto !== null) return `<${v.constructor?.name ?? "object"}>`
      if (seen.has(v)) return "<cycle>"
      seen.add(v)
    }
    return v
  }) ?? "null")
}

export class Proof {
  readonly dir: string
  readonly steps: Step[] = []
  private current: Step | undefined
  private readonly started = new Date()

  constructor(readonly scenario: string, readonly title: string) {
    const stamp = this.started.toISOString().replace(/[:.]/g, "-").slice(0, 19)
    this.dir = join(verifyHome, "runs", `${stamp}-${scenario}`)
    mkdirSync(this.dir, { recursive: true })
  }

  /** Runs one step; a throw marks it failed and stops the scenario. */
  async step<T>(name: string, fn: () => Promise<T> | T): Promise<T> {
    const step: Step = { name, ok: false, ms: 0, evidence: [] }
    this.steps.push(step)
    this.current = step
    const t0 = performance.now()
    process.stdout.write(`  • ${name} … `)
    try {
      const result = await fn()
      step.ok = true
      if (result !== undefined) step.detail = plain(result)
      return result
    } catch (error) {
      step.error = error instanceof Error ? error.message : String(error)
      throw error
    } finally {
      step.ms = Math.round(performance.now() - t0)
      process.stdout.write(step.ok ? `ok (${step.ms} ms)\n` : `FAILED\n    ${step.error}\n`)
      this.current = undefined
    }
  }

  /** Throws with `message` unless `condition`; records the values compared. */
  expect(condition: unknown, message: string, values?: unknown): void {
    if (!condition) throw new Error(values === undefined ? message : `${message}\n    got: ${json(values)}`)
  }

  /** Saves evidence (JSON, text, or a file to copy) under the run folder, tied to the current step. */
  attach(name: string, content: unknown | { file: string }) {
    let file: string
    if (content && typeof content === "object" && "file" in content && typeof (content as { file: unknown }).file === "string") {
      file = join(this.dir, name || basename((content as { file: string }).file))
      copyFileSync((content as { file: string }).file, file)
    } else {
      file = join(this.dir, name)
      writeFileSync(file, typeof content === "string" ? content : json(content))
    }
    this.current?.evidence.push(basename(file))
    return file
  }

  /** Writes report.md and report.json; returns whether every step passed. */
  finish(error?: unknown): boolean {
    const ok = !error && this.steps.every((s) => s.ok)
    const git = spawnSync("git", ["-C", repoRoot, "rev-parse", "--short", "HEAD"], { encoding: "utf8" }).stdout.trim()
    const dirty = spawnSync("git", ["-C", repoRoot, "status", "--porcelain"], { encoding: "utf8" }).stdout.trim().split("\n").filter(Boolean).length
    const lines = [
      `# ${ok ? "PASS" : "FAIL"}: ${this.title}`,
      "",
      `- scenario: \`${this.scenario}\``,
      `- started: ${this.started.toISOString()}, took ${((Date.now() - this.started.getTime()) / 1000).toFixed(1)} s`,
      `- tree: ${git}${dirty ? ` + ${dirty} uncommitted paths` : ""}`,
      "",
      "| | step | ms | evidence |",
      "| --- | --- | --- | --- |",
      ...this.steps.map((s) => `| ${s.ok ? "✅" : "❌"} | ${s.name}${s.error ? `<br>\`${s.error.split("\n")[0]}\`` : ""} | ${s.ms} | ${s.evidence.map((e) => `[${e}](${e})`).join(" ")} |`),
    ]
    if (error && !this.steps.some((s) => s.error)) lines.push("", "```", String(error instanceof Error ? error.stack : error), "```")
    writeFileSync(join(this.dir, "report.md"), lines.join("\n") + "\n")
    writeFileSync(join(this.dir, "report.json"), json({ ok, scenario: this.scenario, title: this.title, steps: this.steps }))
    console.log(`\n${ok ? "PASS" : "FAIL"} ${this.scenario}: ${this.dir}/report.md`)
    return ok
  }
}
