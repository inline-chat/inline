import { describe, expect, it } from "bun:test"
import { readFileSync } from "node:fs"
import path from "node:path"
import { parse } from "yaml"
import { retriedWorkflows } from "./main-health.mjs"
import { lostRunnerDecision, MAX_ATTEMPTS } from "./retry-lost-runners.mjs"

const lostMessage = "The job was not acquired by Runner of type hosted even after multiple attempts"
const run = (extra = {}) => ({
  id: 10, run_number: 10, workflow_id: 7, run_attempt: 1, conclusion: "failure", event: "push", head_branch: "main",
  repository: { id: 1 }, head_repository: { id: 1 }, ...extra,
})
const passed = { id: 1, name: "Swift packages (main)", conclusion: "success", runner_name: "GitHub Actions 1", steps: [{}] }
const lost = { id: 2, name: "macOS app", conclusion: "cancelled", runner_name: "", steps: [] }
const aggregate = { id: 3, name: "Apple validation required", conclusion: "failure", runner_name: "GitHub Actions 2", steps: [{}] }

function github({ jobs = [passed, lost, aggregate] as object[], message = lostMessage, latest = [10] } = {}) {
  return async (request: string) => {
    if (request.includes("/attempts/")) return { jobs }
    if (request.startsWith("/check-runs/")) return [{ message }]
    if (request.startsWith("/actions/workflows/7/runs?branch=main&event=push")) return { workflow_runs: latest.map((run_number) => ({ run_number })) }
    throw new Error(`unexpected ${request}`)
  }
}

describe("lost runner retry", () => {
  it("starts a run again when its only failures never got a machine", async () => {
    expect(await lostRunnerDecision(run(), github())).toEqual({ retry: true, reason: "no runner for macOS app" })
    expect((await lostRunnerDecision(run({ run_attempt: MAX_ATTEMPTS - 1 }), github())).retry).toBe(true)
  })

  it("leaves real failures, other cancellations and forks alone", async () => {
    const failed = { ...lost, id: 4, name: "iOS app", conclusion: "failure", runner_name: "GitHub Actions 3", steps: [{}] }
    const stopped = { ...lost, id: 5, runner_name: "GitHub Actions 4", steps: [{}] }
    for (const [api, value] of [
      [github({ jobs: [passed, lost, failed, aggregate] }), run()],
      [github({ jobs: [passed, failed, aggregate] }), run()],
      [github({ jobs: [passed, stopped, aggregate] }), run()],
      [github({ jobs: [passed, aggregate] }), run()],
      [github({ message: "The run was canceled by @someone." }), run()],
      [github(), run({ conclusion: "success" })],
      [github(), run({ head_repository: { id: 2 } })],
      [github(), run({ head_repository: null })],
    ] as const) expect((await lostRunnerDecision(value, api)).retry).toBe(false)
  })

  it("stops after the last attempt, and never displaces a newer run", async () => {
    expect((await lostRunnerDecision(run({ run_attempt: MAX_ATTEMPTS }), github())).retry).toBe(false)
    expect(await lostRunnerDecision(run(), github({ latest: [11, 10] }))).toEqual({ retry: false, reason: "a newer run replaces it" })
  })

  it("is not stopped by an older run listed first", async () => {
    // GitHub's order for two runs created in the same second: the cancelled duplicate came first.
    expect((await lostRunnerDecision(run(), github({ latest: [9, 10] }))).retry).toBe(true)
  })

  it("runs trusted code with only the rights it needs, on the workflows Main Health expects", () => {
    const root = path.resolve(import.meta.dir, "../..")
    const workflow = parse(readFileSync(path.join(root, ".github/workflows/retry-lost-runners.yml"), "utf8"))
    expect(workflow.on).toEqual({ workflow_run: { workflows: retriedWorkflows, types: ["completed"] } })
    expect(workflow.permissions).toEqual({})
    expect(workflow.jobs.retry.permissions).toEqual({ actions: "write", checks: "read", contents: "read" })
    expect(workflow.jobs.retry.if).toContain("head_repository.full_name == github.repository")
    expect(workflow.jobs.retry.steps[0].with).toMatchObject({ ref: "main", "persist-credentials": false })
  })
})
