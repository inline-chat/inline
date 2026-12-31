// GitHub sometimes has no Mac for a job: it waits about 15 minutes, is cancelled without
// running a step, and turns the whole run red although nothing failed. This starts those
// jobs again. Jobs that passed are kept, and a run with any real failure is left alone.
import { readFileSync } from "node:fs"

const LOST_RUNNER = /was not acquired by Runner of type hosted/
/** Attempts of one run, the first included. The last failure is left red and reported. */
export const MAX_ATTEMPTS = 5

const finishedWell = new Set(["success", "skipped", "neutral"])
// Aggregate jobs ("Apple validation required") fail only because of the jobs before them.
const isAggregate = (job) => job.name.endsWith(" required")

/**
 * Whether to start a finished run's lost jobs again. `api(path)` returns the JSON of a
 * GitHub API path under this repository, or throws.
 */
export async function lostRunnerDecision(run, api) {
  const no = (reason) => ({ retry: false, reason })
  if (finishedWell.has(run.conclusion)) return no("the run did not fail")
  if (!run.repository?.id || run.head_repository?.id !== run.repository.id) return no("the run is from a fork")
  // This attempt's jobs: a later attempt may already have started.
  const { jobs } = await api(`/actions/runs/${run.id}/attempts/${run.run_attempt}/jobs?per_page=100`)
  const failed = jobs.filter((job) => !finishedWell.has(job.conclusion) && !isAggregate(job))
  if (failed.length === 0) return no("no job failed")
  for (const job of failed) {
    if (job.conclusion !== "cancelled" || job.runner_name || job.steps?.length) return no(`${job.name}: ${job.conclusion}`)
    const annotations = await api(`/check-runs/${job.id}/annotations`)
    if (!annotations.some(({ message }) => LOST_RUNNER.test(message ?? ""))) return no(`${job.name} was cancelled for another reason`)
  }
  if (run.run_attempt >= MAX_ATTEMPTS) return no(`no runner after ${run.run_attempt} attempts`)
  // Starting an old run again would take the place of a newer one waiting in its queue.
  // Compare numbers: a push and a label can start two runs in the same second, in any order.
  const branch = encodeURIComponent(run.head_branch)
  const { workflow_runs: latest } = await api(`/actions/workflows/${run.workflow_id}/runs?branch=${branch}&event=${run.event}&per_page=10`)
  if (latest.some(({ run_number }) => run_number > run.run_number)) return no("a newer run replaces it")
  return { retry: true, reason: `no runner for ${failed.map((job) => job.name).join(", ")}` }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const run = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, "utf8")).workflow_run
  const github = async (path, method = "GET") => {
    const response = await fetch(`https://api.github.com/repos/${process.env.GITHUB_REPOSITORY}${path}`, {
      method, headers: { authorization: `Bearer ${process.env.GITHUB_TOKEN}`, accept: "application/vnd.github+json" },
      signal: AbortSignal.timeout(20_000),
    })
    if (!response.ok) throw new Error(`GitHub ${path}: ${response.status} ${await response.text()}`)
    return method === "GET" ? response.json() : undefined
  }
  const { retry, reason } = await lostRunnerDecision(run, github)
  console.log(`${run.name} attempt ${run.run_attempt} on ${run.head_branch}: ${retry ? "retrying" : "left alone"}, ${reason}`)
  if (retry) await github(`/actions/runs/${run.id}/rerun-failed-jobs`, "POST")
}
