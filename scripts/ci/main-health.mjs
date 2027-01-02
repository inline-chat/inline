// Main-red alarm: posts to an Inline thread when a main workflow turns red or green
// again, and once a day lists any main workflow that is still red. Transitions only,
// so a red streak costs one message plus a daily reminder.
import { readFileSync } from "node:fs"
import { lostRunnerDecision } from "./retry-lost-runners.mjs"

/** Workflows whose main runs count. Keep in sync with main-health.yml (a policy test checks it). */
export const watchedWorkflows = [
  "CI",
  "Server Tests",
  "Apple Validation",
  "CLI Build",
  "CLI Update Qualification",
  "CLI Alpha",
  "macOS Tip",
  "iOS Early Testers",
  "Harness compatibility",
  "Hermes stable compatibility",
  "OpenClaw stable compatibility",
  "TLS Posture",
  "Dependency Audit",
  "Grid Stress",
]

/** Workflows that retry-lost-runners.yml watches (a policy test checks it). */
export const retriedWorkflows = ["Apple Validation", "CLI Update Qualification"]

const decisive = new Set(["success", "failure", "timed_out", "startup_failure"])

/** A main run that says something about main: finished with a verdict, not a PR run. */
export function isVerdict(run) {
  return run.head_branch === "main" && run.event !== "pull_request" && decisive.has(run.conclusion)
}

export const isRed = (run) => run.conclusion !== "success"

/**
 * Decide what to post for a finished run, given earlier runs of the same workflow
 * (any order). Returns null, `{ kind: "red" }`, or `{ kind: "green", redSince }`.
 */
export function decide(run, history) {
  if (!isVerdict(run)) return null
  const earlier = history
    .filter((other) => other.id !== run.id && isVerdict(other) && Date.parse(other.created_at) < Date.parse(run.created_at))
    .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))
  const previous = earlier[0]
  if (isRed(run)) return previous && isRed(previous) ? null : { kind: "red" }
  if (!previous || !isRed(previous)) return null
  let streakStart = previous
  for (const other of earlier) {
    if (!isRed(other)) break
    streakStart = other
  }
  return { kind: "green", redSince: streakStart.created_at }
}

const hours = (from, to) => {
  const h = (Date.parse(to) - Date.parse(from)) / 3_600_000
  return h < 1 ? `${Math.max(1, Math.round(h * 60))} min` : `${Math.round(h)} h`
}

const commitLine = (run) => {
  const subject = (run.head_commit?.message ?? "").split("\n")[0].slice(0, 100)
  const author = run.head_commit?.author?.name
  return `\`${run.head_sha.slice(0, 9)}\` ${subject}${author ? ` (${author})` : ""}`
}

export function formatRed(run, failedJobs) {
  const jobs = failedJobs.length ? `\nFailed: ${failedJobs.slice(0, 6).join(", ")}${failedJobs.length > 6 ? `, +${failedJobs.length - 6} more` : ""}` : ""
  return `🔴 **${run.name}** is red on main\n${commitLine(run)}${jobs}\n[Open run](${run.html_url})`
}

export function formatGreen(run, redSince) {
  return `✅ **${run.name}** is green on main again after ${hours(redSince, run.updated_at ?? run.created_at)}\n${commitLine(run)}\n[Open run](${run.html_url})`
}

/** Daily reminder: `latest` maps workflow name to its latest verdict run and the start of its red streak. */
export function formatStillRed(entries, now) {
  const red = entries.filter((entry) => entry.run && isRed(entry.run))
  if (!red.length) return null
  const lines = red.map((entry) => `- **${entry.run.name}** red for ${hours(entry.redSince, now)}: [last run](${entry.run.html_url})`)
  return `🔴 Still red on main:\n${lines.join("\n")}`
}

async function github(path) {
  const response = await fetch(`https://api.github.com/repos/${process.env.GITHUB_REPOSITORY}${path}`, {
    headers: { authorization: `Bearer ${process.env.GITHUB_TOKEN}`, accept: "application/vnd.github+json" },
  })
  if (!response.ok) throw new Error(`GitHub ${path}: ${response.status} ${await response.text()}`)
  return response.json()
}

const mainRuns = async (workflowId) =>
  (await github(`/actions/workflows/${workflowId}/runs?branch=main&status=completed&per_page=50`)).workflow_runs

async function post(text) {
  const token = process.env.INLINE_BOT_TOKEN
  const chatId = Number(process.env.INLINE_CHAT_ID)
  if (!token || !Number.isFinite(chatId) || chatId <= 0) {
    console.log(`Inline alarm not configured (INLINE_ALERTS_BOT_TOKEN / INLINE_CI_CHAT_ID). Would post:\n${text}`)
    return
  }
  const response = await fetch("https://api.inline.chat/bot/sendMessage", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify({ chat_id: chatId, text }),
  })
  const body = await response.json().catch(() => ({}))
  if (!response.ok || body.ok === false) throw new Error(`Inline sendMessage: ${response.status} ${body.error_code ?? ""} ${body.description ?? ""}`)
  console.log(`Posted to Inline:\n${text}`)
}

async function onWorkflowRun() {
  const run = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, "utf8")).workflow_run
  const decision = decide(run, await mainRuns(run.workflow_id))
  if (!decision) return console.log(`${run.name} ${run.conclusion} on ${run.head_branch} (${run.event}): no change`)
  if (decision.kind === "green") return post(formatGreen(run, decision.redSince))
  // Only a missing Mac: retry-lost-runners.yml starts it again, and its last attempt posts.
  if (retriedWorkflows.includes(run.name)) {
    const lost = await lostRunnerDecision(run, github).catch((error) => ({ retry: false, reason: error.message }))
    if (lost.retry) return console.log(`${run.name}: ${lost.reason}; it is being retried, nothing to post`)
  }
  const jobs = (await github(`/actions/runs/${run.id}/jobs?per_page=100`)).jobs
  await post(formatRed(run, jobs.filter((job) => decisive.has(job.conclusion) && job.conclusion !== "success").map((job) => job.name)))
}

async function daily() {
  const workflows = (await github("/actions/workflows?per_page=100")).workflows.filter((workflow) => watchedWorkflows.includes(workflow.name))
  const entries = []
  for (const workflow of workflows) {
    const runs = (await mainRuns(workflow.id)).filter(isVerdict).sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))
    let redSince = runs[0]?.created_at
    for (const run of runs) {
      if (!isRed(run)) break
      redSince = run.created_at
    }
    entries.push({ run: runs[0], redSince })
  }
  const text = formatStillRed(entries, new Date().toISOString())
  if (text) await post(text)
  else console.log("Main is green across watched workflows")
}

if (import.meta.url === `file://${process.argv[1]}`) {
  await (process.env.GITHUB_EVENT_NAME === "workflow_run" ? onWorkflowRun() : daily())
}
