import { db } from "@in/server/db"
import { chats, messages } from "@in/server/db/schema"
import { clearExpiredChatHistory } from "@in/server/modules/historyClear"
import { Log } from "@in/server/utils/log"
import { and, isNotNull, notInArray, sql } from "drizzle-orm"

const log = new Log("modules.autoDelete")

const SWEEP_INTERVAL_MS = 10 * 60 * 1000

/**
 * A chat is cleared once its oldest message is this far past the period. Each clear then takes
 * at least this much history, so an active chat gets about one clear update an hour instead of
 * one per sweep. Messages can outlive the period by up to this plus the sweep interval.
 */
export const AUTO_DELETE_SLACK_SECONDS = 60 * 60

const DEFAULT_BATCH_SIZE = 25
/** A backlog is cleared a pass at a time; one sweep stops starting passes after this long. */
const SWEEP_BUDGET_MS = 3 * 60 * 1000
const MAX_PASSES_PER_CHAT = 50
/** A chat whose clear throws (e.g. a statement timeout) waits 10 min, then doubling, up to a day. */
const FAILURE_BACKOFF_BASE_MS = SWEEP_INTERVAL_MS
const FAILURE_BACKOFF_MAX_MS = 24 * 60 * 60 * 1000

const failures = new Map<number, { count: number; retryAt: number }>()

let timer: ReturnType<typeof setInterval> | undefined
let inFlight: Promise<unknown> | undefined

export type AutoDeleteSweep = {
  dueChats: number
  clearedChats: number
  failedChats: number
  passes: number
}

/**
 * Clears history past each chat's auto-delete period, a batch of due chats at a time.
 *
 * Safe on every server at once: each clear locks its chat rows without waiting (retrying a few
 * times), re-reads the period under that lock and skips the chat when the period changed or when
 * nothing is past the period plus the slack any more, so a second server that picked the same
 * chat does nothing. Random order keeps two servers from walking the same chats in step. A long
 * backlog goes a pass at a time within the sweep's budget; a chat whose clear throws is backed off.
 */
export async function sweepAutoDelete(
  options: { now?: Date; batchSize?: number; messagesPerPass?: number } = {},
): Promise<AutoDeleteSweep> {
  const now = options.now ?? new Date()
  const nowSeconds = Math.floor(now.getTime() / 1000)
  const batchSize = options.batchSize ?? DEFAULT_BATCH_SIZE
  const startedAt = Date.now()
  const backedOff = Array.from(failures)
    .filter(([, failure]) => failure.retryAt > startedAt)
    .map(([chatId]) => chatId)

  const due = await db
    .select()
    .from(chats)
    .where(
      and(
        isNotNull(chats.autoDeletePeriod),
        sql`exists (
          select 1 from ${messages}
          where ${messages.chatId} = ${chats.id}
            and ${messages.date} < (to_timestamp(${nowSeconds}::double precision) at time zone 'UTC')
              - make_interval(secs => ${chats.autoDeletePeriod} + ${AUTO_DELETE_SLACK_SECONDS})
        )`,
        backedOff.length > 0 ? notInArray(chats.id, backedOff) : undefined,
      ),
    )
    .orderBy(sql`random()`)
    .limit(batchSize)

  const sweep: AutoDeleteSweep = { dueChats: due.length, clearedChats: 0, failedChats: 0, passes: 0 }

  for (const chat of due) {
    if (Date.now() - startedAt > SWEEP_BUDGET_MS) break
    const period = chat.autoDeletePeriod
    if (period == null) continue
    const cutoffDate = new Date((nowSeconds - period) * 1000)
    const dueBefore = new Date((nowSeconds - period - AUTO_DELETE_SLACK_SECONDS) * 1000)
    try {
      let cleared = false
      for (let pass = 0; pass < MAX_PASSES_PER_CHAT; pass += 1) {
        // A later pass runs only because the last one stopped short of the cutoff: no slack needed.
        const result = await clearExpiredChatHistory({
          chat,
          period,
          cutoffDate,
          dueBefore: pass === 0 ? dueBefore : cutoffDate,
          maxMessages: options.messagesPerPass,
        })
        if (!result.cleared) break
        cleared = true
        sweep.passes += 1
        if (!result.more || Date.now() - startedAt > SWEEP_BUDGET_MS) break
      }
      if (cleared) sweep.clearedChats += 1
      failures.delete(chat.id)
    } catch (error) {
      sweep.failedChats += 1
      const count = (failures.get(chat.id)?.count ?? 0) + 1
      const delay = Math.min(FAILURE_BACKOFF_BASE_MS * 2 ** (count - 1), FAILURE_BACKOFF_MAX_MS)
      failures.set(chat.id, { count, retryAt: Date.now() + delay })
      log.error("Auto-delete failed for chat", { chatId: chat.id, failures: count, error })
    }
  }

  return sweep
}

/** Test hook: forget chats backed off after failures. */
export function resetAutoDeleteBackoff(): void {
  failures.clear()
}

export function startAutoDeleteSweeper(): void {
  if (timer) return
  timer = setInterval(() => {
    if (inFlight) return
    inFlight = sweepAutoDelete()
      .then((sweep) => {
        if (sweep.dueChats > 0) log.info("Auto-delete sweep", sweep)
      })
      .catch((error: unknown) => log.warn("Auto-delete sweep failed", { error }))
      .finally(() => {
        inFlight = undefined
      })
  }, SWEEP_INTERVAL_MS)
  timer.unref?.()
}

export async function stopAutoDeleteSweeper(): Promise<void> {
  if (timer) clearInterval(timer)
  timer = undefined
  await inFlight
}
