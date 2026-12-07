import { claimDueSchedules, runLeasedSchedule } from "@in/server/modules/schedules/runner"
import { Log } from "@in/server/utils/log"

const log = new Log("schedules.worker")

/** How often due schedules are picked up; a run posts at most this late. */
const TICK_MS = 5_000
const BATCH = 20
/** Runs posted at once; each is a normal send, so keep the burst small. */
const CONCURRENCY = 4

let timer: ReturnType<typeof setInterval> | undefined
let inFlight: Promise<void> | undefined
let stopping = false

async function tick(): Promise<void> {
  // Drain whole batches so a backlog after downtime clears in one tick.
  while (!stopping) {
    const { owner, ids } = await claimDueSchedules(new Date(), BATCH)
    if (ids.length === 0) return
    for (let i = 0; i < ids.length && !stopping; i += CONCURRENCY) {
      await Promise.all(ids.slice(i, i + CONCURRENCY).map((id) => runLeasedSchedule(id, owner, new Date())))
    }
    if (ids.length < BATCH) return
  }
}

/** Posts due scheduled messages. Runs on the worker process only, like the other sweepers. */
export function startScheduleWorker(): void {
  if (timer) return
  stopping = false
  timer = setInterval(() => {
    if (inFlight || stopping) return
    inFlight = tick()
      .catch((error: unknown) => log.error("Schedule tick failed", { error }))
      .finally(() => {
        inFlight = undefined
      })
  }, TICK_MS)
  timer.unref?.()
}

/** Lets the current runs finish; leases left behind lapse and another start picks them up. */
export async function stopScheduleWorker(): Promise<void> {
  stopping = true
  if (timer) clearInterval(timer)
  timer = undefined
  await inFlight
}
