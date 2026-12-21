import { randomBytes } from "node:crypto"
import { Proof } from "./proof.ts"

export type ScenarioContext = {
  /** Short random ID for this run: unique usernames, message markers. */
  runId: string
  /** A stable address per role, so reruns reuse the same accounts (`VERIFY_FRESH_ACCOUNTS=1` for new ones). */
  email: (role: string) => string
  /** Registers cleanups to run after the scenario, pass or fail. */
  cleanup: (...fns: Array<() => unknown>) => void
  /** Simulator UDID when the run targets one (`--sim`). */
  sim?: string
}

export type Scenario = {
  name: string
  title: string
  run: (proof: Proof, ctx: ScenarioContext) => Promise<void>
}

export const runScenario = async (scenario: Scenario, opts: { sim?: string } = {}) => {
  const proof = new Proof(scenario.name, scenario.title)
  const runId = randomBytes(3).toString("hex")
  const prefix = process.env.VERIFY_FRESH_ACCOUNTS ? `${runId}-` : ""
  const cleanups: Array<() => unknown> = []
  const ctx: ScenarioContext = {
    runId,
    email: (role) => `verify-${prefix}${role}@inline.test`,
    cleanup: (...fns) => cleanups.push(...fns),
    sim: opts.sim,
  }
  console.log(`${scenario.name}: ${scenario.title}`)
  let error: unknown
  try {
    await scenario.run(proof, ctx)
  } catch (e) {
    error = e
  } finally {
    for (const fn of cleanups.reverse()) await Promise.resolve().then(fn).catch(() => {})
  }
  return { ok: proof.finish(error), dir: proof.dir }
}
