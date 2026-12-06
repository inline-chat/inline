import { describe, expect, it } from "bun:test"
import { readdirSync, readFileSync } from "node:fs"
import path from "node:path"
import { parse } from "yaml"
import { decide, formatGreen, formatRed, formatStillRed, watchedWorkflows } from "./main-health.mjs"

const run = (id: number, conclusion: string, hour: number, extra: Record<string, unknown> = {}) => ({
  id,
  name: "Server Tests",
  conclusion,
  head_branch: "main",
  event: "push",
  created_at: new Date(Date.UTC(2026, 11, 1, hour)).toISOString(),
  updated_at: new Date(Date.UTC(2026, 11, 1, hour, 20)).toISOString(),
  head_sha: "68c9cfc321382142a4495644ab864316c0da16da",
  head_commit: { message: "server: bump ws\n\nbody", author: { name: "Mo" } },
  html_url: `https://github.com/inline-chat/inline/actions/runs/${id}`,
  ...extra,
})

describe("main health alarm", () => {
  it("posts once when main turns red, not again while it stays red", () => {
    expect(decide(run(2, "failure", 2), [run(1, "success", 1)])).toEqual({ kind: "red" })
    expect(decide(run(3, "failure", 3), [run(1, "success", 1), run(2, "failure", 2)])).toBeNull()
    expect(decide(run(2, "success", 2), [run(1, "success", 1)])).toBeNull()
  })

  it("posts green with the start of the red streak, skipping cancelled runs", () => {
    const history = [run(1, "success", 1), run(2, "failure", 2), run(3, "cancelled", 3), run(4, "timed_out", 4)]
    expect(decide(run(5, "success", 49), history)).toEqual({ kind: "green", redSince: run(2, "failure", 2).created_at })
    expect(decide(run(4, "failure", 4), [run(1, "success", 1), run(3, "cancelled", 3)])).toEqual({ kind: "red" })
  })

  it("ignores pull request runs, other branches, and runs without a verdict", () => {
    expect(decide(run(2, "failure", 2, { event: "pull_request" }), [run(1, "success", 1)])).toBeNull()
    expect(decide(run(2, "failure", 2, { head_branch: "claude/x" }), [run(1, "success", 1)])).toBeNull()
    expect(decide(run(2, "cancelled", 2), [run(1, "success", 1)])).toBeNull()
    expect(decide(run(2, "failure", 2), [run(1, "success", 1, { event: "pull_request" }), run(0, "failure", 0)])).toBeNull()
  })

  it("formats short messages with commit, failed jobs, duration and link", () => {
    expect(formatRed(run(2, "failure", 2), ["test", "audit"])).toBe(
      "🔴 **Server Tests** is red on main\n`68c9cfc32` server: bump ws (Mo)\nFailed: test, audit\n[Open run](https://github.com/inline-chat/inline/actions/runs/2)")
    expect(formatGreen(run(5, "success", 49), run(2, "failure", 2).created_at)).toContain("green on main again after 47 h")
    expect(formatStillRed([{ run: run(2, "success", 2), redSince: "" }], "2026-12-03T00:00:00Z")).toBeNull()
    expect(formatStillRed([{ run: run(2, "failure", 2), redSince: run(2, "failure", 2).created_at }], "2026-12-03T02:00:00Z")).toContain("**Server Tests** red for 48 h")
  })

  it("watches exactly the workflows the trigger lists, and they all exist", () => {
    const root = path.resolve(import.meta.dir, "../..")
    const trigger = (parse(readFileSync(path.join(root, ".github/workflows/main-health.yml"), "utf8")) as { on: { workflow_run: { workflows: string[] } } }).on.workflow_run.workflows
    expect(trigger).toEqual(watchedWorkflows)
    const names = readdirSync(path.join(root, ".github/workflows")).filter((file) => file.endsWith(".yml"))
      .map((file) => (parse(readFileSync(path.join(root, ".github/workflows", file), "utf8")) as { name: string }).name)
    for (const name of watchedWorkflows) expect(names, name).toContain(name)
  })
})
