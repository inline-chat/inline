// Runs named checks one after another; one failing never stops the rest. Writes results.json.
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { home } from "./stack.ts"
type Result = { name: string; ok: boolean; seconds: number; note?: string }
export const results: Result[] = []
const only = process.env.SOAK_ONLY ? new RegExp(process.env.SOAK_ONLY) : undefined
export const say = (...a: unknown[]) => console.log(new Date().toISOString().slice(11, 19), ...a)
export const expect = (ok: unknown, note: string) => { if (!ok) throw new Error(note) }
export const check = async (name: string, run: () => Promise<string | void>, limit = 240_000) => {
  if (only && !only.test(name)) return
  limit *= Number(process.env.SOAK_PATIENCE ?? 1) // a debug build on a busy computer needs longer
  const started = performance.now()
  let result: Result
  try {
    const note = await Promise.race([run(), Bun.sleep(limit).then(() => { throw new Error(`still running after ${limit / 1000}s`) })])
    result = { name, ok: true, seconds: 0, ...(note ? { note } : {}) }
  } catch (error: any) { result = { name, ok: false, seconds: 0, note: String(error?.message ?? error).slice(0, 1200) } }
  result.seconds = Math.round((performance.now() - started) / 100) / 10
  results.push(result)
  say(result.ok ? "ok  " : "FAIL", name, `${result.seconds}s`, result.note ?? "")
  writeFileSync(join(home, "results.json"), JSON.stringify(results, null, 1))
}
export const finish = () => { const bad = results.filter((r) => !r.ok); say(`${results.length - bad.length} ok, ${bad.length} failed`); return bad.length }
