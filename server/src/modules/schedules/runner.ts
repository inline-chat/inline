import { createHash, randomUUID } from "node:crypto"
import { MessageEntity_Type, MessageSendMode, type InputPeer, type MessageEntities } from "@inline-chat/protocol/core"
import { db } from "@in/server/db"
import { UsersModel } from "@in/server/db/models/users"
import { chats, messages, type DbChat, type DbUser } from "@in/server/db/schema"
import {
  schedulePauseReasons,
  scheduleRunReasons,
  scheduleRunStatuses,
  scheduleRuns,
  scheduleStates,
  schedules,
  type DbSchedule,
  type DbScheduleRun,
} from "@in/server/db/schema/schedules"
import { createSubthread } from "@in/server/functions/messages.createSubthread"
import { forwardMessages } from "@in/server/functions/messages.forwardMessages"
import { reserveChatIds } from "@in/server/functions/messages.reserveChatIds"
import { sendMessage, type ScheduledSend } from "@in/server/functions/messages.sendMessage"
import type { FunctionContext } from "@in/server/functions/_types"
import { chatAgentContext } from "@in/server/modules/agentConfiguration"
import { AccessGuards } from "@in/server/modules/authorization/accessGuards"
import { canMessageBot } from "@in/server/modules/agents/access"
import { agentContextOf, entitiesFromBytes } from "@in/server/modules/schedules/codec"
import { countRunsBetween, isValidTimeZone, nextRunAfter } from "@in/server/modules/schedules/recurrence"
import { encodePeerFromChat } from "@in/server/realtime/encoders/encodePeer"
import { RealtimeRpcError } from "@in/server/realtime/errors"
import { Log } from "@in/server/utils/log"
import { and, desc, eq, gt, inArray, isNull, lt, lte, or, sql, type SQL } from "drizzle-orm"
import { publishSchedule } from "@in/server/modules/schedules/updates"

const log = new Log("schedules.runner")

/** A worker holds a schedule this long; a crashed worker's lease lapses and another takes over. */
export const LEASE_MS = 2 * 60 * 1000
/** A pending run older than this was left by a crashed worker and is posted again (idempotently). */
const STALE_PENDING_MS = 2 * 60 * 1000
/** Notify the owner once after this many failed runs in a row, and pause after the second limit. */
export const FAILURE_NOTICE_AT = 3
export const FAILURE_PAUSE_AT = 10
/** A one-off that failed retries after this backoff (doubling, capped). */
const RETRY_BASE_MS = 60 * 1000
const RETRY_MAX_MS = 60 * 60 * 1000

type ScheduleChanges = Omit<Partial<typeof schedules.$inferInsert>, "revision"> & { revision: SQL; updatedAt: Date }

type Outcome =
  | { kind: "posted"; chatId: number; messageId: number }
  | { kind: "skipped"; reason: number }
  | { kind: "paused"; pauseReason: number; runReason: number }
  | { kind: "failed" }

/** The idempotency key of one run: the same schedule and occurrence always send the same id. */
export function runRandomId(scheduleId: number, occurrence: number): bigint {
  const digest = createHash("sha256").update(`schedule:${scheduleId}:${occurrence}`).digest()
  // 63 bits, never zero, so it fits a signed bigint column and reads as "set".
  return (digest.readBigUInt64BE(0) & 0x7fff_ffff_ffff_ffffn) | 1n
}

const ownerContext = (ownerUserId: number): FunctionContext => ({
  currentUserId: ownerUserId,
  // No live session: every one of the owner's sessions receives the sent message.
  currentSessionId: 0,
  isBot: false,
})

const isOwnChat = (chat: Pick<DbChat, "type" | "minUserId" | "maxUserId">, userId: number) =>
  chat.type === "private" && chat.minUserId === userId && chat.maxUserId === userId

/**
 * Leases due schedules, and schedules with a run a crashed worker left pending. The conditional
 * update is the lock: of two workers racing for a row, only one sees it unleased.
 */
export async function claimDueSchedules(now: Date, limit: number): Promise<{ owner: string; ids: number[] }> {
  const owner = randomUUID()
  const staleBefore = new Date(now.getTime() - STALE_PENDING_MS)
  const unleased = or(isNull(schedules.leaseUntil), lt(schedules.leaseUntil, now))
  const candidates = db
    .select({ id: schedules.id })
    .from(schedules)
    .where(
      and(
        unleased,
        or(
          and(eq(schedules.state, scheduleStates.active), lte(schedules.nextRunAt, now)),
          inArray(
            schedules.id,
            db
              .select({ id: scheduleRuns.scheduleId })
              .from(scheduleRuns)
              .where(and(eq(scheduleRuns.status, scheduleRunStatuses.pending), lt(scheduleRuns.date, staleBefore))),
          ),
        ),
      ),
    )
    .orderBy(schedules.nextRunAt)
    .limit(limit)
  const rows = await db
    .update(schedules)
    .set({ leaseOwner: owner, leaseUntil: new Date(now.getTime() + LEASE_MS) })
    .where(and(inArray(schedules.id, candidates), unleased))
    // Ids only: each row is read (and its text decrypted) inside its own run, so one bad row can't
    // hold the whole batch.
    .returning({ id: schedules.id })
  return { owner, ids: rows.map((row) => row.id) }
}

const leased = (row: Pick<DbSchedule, "id">, owner: string) =>
  and(eq(schedules.id, row.id), eq(schedules.leaseOwner, owner))

async function releaseLease(id: number, owner: string): Promise<void> {
  await db.update(schedules).set({ leaseOwner: null, leaseUntil: null }).where(leased({ id }, owner))
}

/** Extends the lease and reads the schedule; undefined when another worker has taken it over. */
async function renewLease(id: number, owner: string, now: Date): Promise<DbSchedule | undefined> {
  const [row] = await db
    .update(schedules)
    .set({ leaseUntil: new Date(now.getTime() + LEASE_MS) })
    .where(leased({ id }, owner))
    .returning()
  return row
}

/**
 * Runs one leased schedule: finishes a run left pending first; otherwise records the due run and
 * moves the schedule to its next time in one transaction, then posts it.
 */
export async function runLeasedSchedule(id: number, owner: string, now: Date): Promise<void> {
  try {
    // The batch was claimed together; renew so a slow batch can't post on a lapsed lease.
    const row = await renewLease(id, owner, now)
    if (!row) return
    const [pending] = await db
      .select()
      .from(scheduleRuns)
      .where(and(eq(scheduleRuns.scheduleId, row.id), eq(scheduleRuns.status, scheduleRunStatuses.pending)))
      .orderBy(scheduleRuns.occurrence)
      .limit(1)
    if (pending && row.state !== scheduleStates.active) {
      // Left by a crashed run of a schedule paused since: don't post it after all.
      await db
        .update(scheduleRuns)
        .set({ status: scheduleRunStatuses.skipped, reason: scheduleRunReasons.skippedByOwner })
        .where(and(eq(scheduleRuns.id, pending.id), eq(scheduleRuns.status, scheduleRunStatuses.pending)))
      return
    }
    const run = pending ?? (await materializeDueRun(row, owner, now))
    if (!run) return
    const [fresh] = await db.select().from(schedules).where(leased(row, owner)).limit(1)
    if (!fresh) return
    const outcome = await postRun(fresh, run)
    await finishRun(fresh, run, outcome, owner, new Date())
  } catch (error) {
    log.error("Schedule run failed", { error, scheduleId: id })
  } finally {
    await releaseLease(id, owner).catch((error: unknown) => log.error("Failed to release schedule lease", { error }))
  }
}

/**
 * Records the run that is due now; folds runs missed during downtime into it. A one-off that failed
 * retries its own run, so the retry keeps the run's idempotency key and reserved thread.
 */
async function materializeDueRun(row: DbSchedule, owner: string, now: Date): Promise<DbScheduleRun | undefined> {
  if (row.state !== scheduleStates.active || !row.nextRunAt || row.nextRunAt > now) return undefined
  return await db.transaction(async (tx) => {
    const [last] = await tx
      .select()
      .from(scheduleRuns)
      .where(eq(scheduleRuns.scheduleId, row.id))
      .orderBy(desc(scheduleRuns.occurrence))
      .limit(1)
    const dueAt = row.nextRunAt!
    let missedCount = 0
    let nextRunAt: Date | null = row.nextRunAt
    if (row.rule) {
      missedCount = countRunsBetween(row.rule, dueAt.getTime(), now.getTime())
      const next = nextRunAfter(row.rule, now.getTime())
      // A repeat moves on now; the run row keeps this run until it posts.
      nextRunAt = next !== undefined ? new Date(next) : null
    }
    // Every write here is fenced by the lease, so a worker that lost it records nothing.
    const updated = await tx
      .update(schedules)
      .set(
        row.rule
          ? { nextRunAt, revision: sql`${schedules.revision} + 1`, updatedAt: new Date() }
          : { updatedAt: new Date() },
      )
      .where(leased(row, owner))
      .returning({ id: schedules.id })
    if (updated.length === 0) return undefined
    if (!row.rule && last?.status === scheduleRunStatuses.failed) {
      const [retry] = await tx
        .update(scheduleRuns)
        .set({ status: scheduleRunStatuses.pending, reason: null, date: now })
        .where(eq(scheduleRuns.id, last.id))
        .returning()
      return retry
    }
    const occurrence = (last?.occurrence ?? 0) + 1
    const [run] = await tx
      .insert(scheduleRuns)
      .values({ scheduleId: row.id, occurrence, dueAt, randomId: runRandomId(row.id, occurrence), missedCount })
      .onConflictDoNothing()
      .returning()
    return run
  })
}

/** The bot a run is for: the one named, else the bot of the DM or of the thread bound to one. */
async function runBot(row: DbSchedule, chat: DbChat, ownerId: number): Promise<number | undefined> {
  if (row.delivery.botUserId !== undefined) return row.delivery.botUserId
  if (chat.type === "private" && chat.minUserId != null && chat.maxUserId != null && chat.minUserId !== chat.maxUserId) {
    const peerId = chat.minUserId === ownerId ? chat.maxUserId : chat.minUserId
    const peer = await UsersModel.getUserById(peerId)
    return peer?.bot === true ? peer.id : undefined
  }
  const bound = chatAgentContext(chat)?.botUserId
  return bound !== undefined ? Number(bound) : undefined
}

/**
 * Posts a run as the schedule's owner. Every failure becomes an outcome, never an exception.
 * `manual` is the owner's Run now, which posts even when the bot is behind.
 */
export async function postRun(row: DbSchedule, run: DbScheduleRun, options: { manual?: boolean } = {}): Promise<Outcome> {
  const owner = await UsersModel.getUserById(row.ownerUserId)
  if (!owner || owner.deleted === true) {
    return { kind: "paused", pauseReason: schedulePauseReasons.ownerInactive, runReason: scheduleRunReasons.noAccess }
  }
  // Access is checked again on every run: the owner may have left the chat or the space since,
  // or lost the message a reminder forwards.
  const noAccess = { kind: "paused", pauseReason: schedulePauseReasons.noAccess, runReason: scheduleRunReasons.noAccess } as const
  const [chat] = await db.select().from(chats).where(eq(chats.id, row.chatId)).limit(1)
  if (!chat || !(await AccessGuards.hasChatAccess(chat, owner.id))) return noAccess
  if (row.forwardFromChatId != null && row.forwardMessageId != null) {
    const [source] = await db.select().from(chats).where(eq(chats.id, row.forwardFromChatId)).limit(1)
    if (!source || !(await AccessGuards.hasChatAccess(source, owner.id))) return noAccess
    if (!(await messageExists(source.id, row.forwardMessageId))) return noAccess
  }

  const botUserId = await runBot(row, chat, owner.id)
  let bot: DbUser | undefined
  if (botUserId !== undefined) {
    bot = await UsersModel.getUserById(botUserId)
    if (!bot || bot.bot !== true || bot.deleted === true || !(await canMessageBot(bot, owner.id))) {
      return {
        kind: "paused",
        pauseReason: schedulePauseReasons.botUnavailable,
        runReason: scheduleRunReasons.botUnavailable,
      }
    }
    if (!options.manual && row.rule && bot.online !== true && (await previousRunUnanswered(row, run, bot.id))) {
      return { kind: "skipped", reason: scheduleRunReasons.botOffline }
    }
  }

  try {
    const target =
      row.delivery.mode === "newThread"
        ? await runThread(row, run, chat, owner.id, row.rule?.timeZone ?? validZone(owner.timeZone))
        : chat
    const scheduled: ScheduledSend = {
      ...(row.rule ? { scheduleId: row.id } : {}),
      reminder: isOwnChat(target, owner.id),
    }
    const peerId = encodePeerFromChat(target, { currentUserId: owner.id })
    const sent =
      row.forwardMessageId != null && row.forwardFromChatId != null
        ? await forwardRun(row, run, peerId, owner.id, scheduled)
        : await sendRun(row, run, peerId, target, bot, owner.id, scheduled)
    return { kind: "posted", chatId: target.id, messageId: sent }
  } catch (error) {
    return failureOutcome(error, row)
  }
}

function failureOutcome(error: unknown, row: DbSchedule): Outcome {
  if (RealtimeRpcError.is(error)) {
    const code = error.code
    if (code === RealtimeRpcError.Code.PEER_ID_INVALID || code === RealtimeRpcError.Code.CHAT_ID_INVALID) {
      return { kind: "paused", pauseReason: schedulePauseReasons.noAccess, runReason: scheduleRunReasons.noAccess }
    }
    if (code === RealtimeRpcError.Code.AGENT_GRANT_REQUIRED) {
      return {
        kind: "paused",
        pauseReason: schedulePauseReasons.botUnavailable,
        runReason: scheduleRunReasons.botUnavailable,
      }
    }
  }
  log.warn("Schedule run could not post", { error, scheduleId: row.id })
  return { kind: "failed" }
}

/** The previous posted run is still waiting for the bot: it hasn't posted in that chat since. */
async function previousRunUnanswered(row: DbSchedule, run: DbScheduleRun, botUserId: number): Promise<boolean> {
  const [previous] = await db
    .select()
    .from(scheduleRuns)
    .where(
      and(
        eq(scheduleRuns.scheduleId, row.id),
        eq(scheduleRuns.status, scheduleRunStatuses.posted),
        lt(scheduleRuns.occurrence, run.occurrence),
      ),
    )
    .orderBy(desc(scheduleRuns.occurrence))
    .limit(1)
  if (!previous || previous.chatId == null || previous.messageId == null) return false
  return !(await botRepliedAfter(previous.chatId, previous.messageId, botUserId))
}

async function messageExists(chatId: number, messageId: number): Promise<boolean> {
  const [message] = await db
    .select({ id: messages.globalId })
    .from(messages)
    .where(and(eq(messages.chatId, chatId), eq(messages.messageId, messageId)))
    .limit(1)
  return message !== undefined
}

const validZone = (zone: string | null | undefined): string => (zone && isValidTimeZone(zone) ? zone : "UTC")

export async function botRepliedAfter(chatId: number, messageId: number, botUserId: number): Promise<boolean> {
  const [reply] = await db
    .select({ id: messages.globalId })
    .from(messages)
    .where(and(eq(messages.chatId, chatId), eq(messages.fromId, botUserId), gt(messages.messageId, messageId)))
    .limit(1)
  return reply !== undefined
}

/**
 * The run's own thread. Its chat id is reserved and saved on the run before the thread is made, so a
 * retry after a crash finds the thread instead of making a second one.
 */
async function runThread(
  row: DbSchedule,
  run: DbScheduleRun,
  parent: DbChat,
  ownerId: number,
  timeZone: string,
): Promise<DbChat> {
  if (row.delivery.mode !== "newThread") return parent
  const context = ownerContext(ownerId)
  let reservedChatId = run.reservedChatId
  if (reservedChatId == null) {
    const reserved = await reserveChatIds({ count: 1 }, context)
    reservedChatId = Number(reserved.reservations[0]!.chatId)
    await db.update(scheduleRuns).set({ reservedChatId }).where(eq(scheduleRuns.id, run.id))
  }
  const [existing] = await db.select().from(chats).where(eq(chats.id, reservedChatId)).limit(1)
  if (existing) return existing
  const label = new Intl.DateTimeFormat("en-US", { timeZone, month: "short", day: "numeric" }).format(run.dueAt)
  await createSubthread(
    {
      parentChatId: BigInt(parent.id),
      title: `${row.delivery.title} · ${label}`,
      agentContext: agentContextOf(row.delivery),
      reservedChatId: BigInt(reservedChatId),
    },
    context,
  )
  const [created] = await db.select().from(chats).where(eq(chats.id, reservedChatId)).limit(1)
  if (!created) throw RealtimeRpcError.InternalError()
  return created
}

async function sendRun(
  row: DbSchedule,
  run: DbScheduleRun,
  peerId: InputPeer,
  target: DbChat,
  bot: DbUser | undefined,
  ownerId: number,
  scheduled: ScheduledSend,
): Promise<number> {
  const addressed = addressBot(row.text ?? "", entitiesFromBytes(row.entities), target, bot)
  // A deleted reply target doesn't stop the run; it posts without the reply.
  const replyTo =
    row.replyToMessageId != null && row.delivery.mode === "sameChat" && (await messageExists(target.id, row.replyToMessageId))
      ? row.replyToMessageId
      : undefined
  const result = await sendMessage(
    {
      peerId,
      message: addressed.text,
      entities: addressed.entities,
      ...(replyTo !== undefined ? { replyToMessageId: BigInt(replyTo) } : {}),
      randomId: run.randomId,
      ...(row.silent ? { sendMode: MessageSendMode.MODE_SILENT } : {}),
      scheduled,
    },
    ownerContext(ownerId),
  )
  return sentMessageId(result.updates)
}

async function forwardRun(
  row: DbSchedule,
  run: DbScheduleRun,
  toPeerId: InputPeer,
  ownerId: number,
  scheduled: ScheduledSend,
): Promise<number> {
  const result = await forwardMessages(
    {
      fromPeerId: { type: { oneofKind: "chat", chat: { chatId: BigInt(row.forwardFromChatId!) } } },
      toPeerId,
      messageIds: [BigInt(row.forwardMessageId!)],
      randomId: run.randomId,
      scheduled,
    },
    ownerContext(ownerId),
  )
  const messageId = result.messageIds[0]
  if (messageId === undefined) throw RealtimeRpcError.MessageIdInvalid()
  return messageId
}

const sentMessageId = (updates: Awaited<ReturnType<typeof sendMessage>>["updates"]): number => {
  for (const update of updates) {
    if (update.update.oneofKind === "updateMessageId") return Number(update.update.updateMessageId.messageId)
    if (update.update.oneofKind === "newMessage" && update.update.newMessage.message) {
      return Number(update.update.newMessage.message.id)
    }
  }
  throw RealtimeRpcError.InternalError()
}

/**
 * Makes the text start with the bot's mention, which is what wakes a bot in a thread that isn't bound
 * to it. Its DM and threads bound to it need no mention; a text that already opens with one is kept.
 */
export function addressBot(
  text: string,
  entities: MessageEntities | undefined,
  target: Pick<DbChat, "type" | "minUserId" | "maxUserId" | "agentContext">,
  bot: Pick<DbUser, "id" | "username" | "firstName"> | undefined,
): { text: string; entities: MessageEntities | undefined } {
  if (!bot) return { text, entities }
  const isBotDm = target.type === "private" && (target.minUserId === bot.id || target.maxUserId === bot.id)
  const boundTo = chatAgentContext(target)
  if (isBotDm || Number(boundTo?.botUserId) === bot.id) return { text, entities }
  const leading = entities?.entities.find(
    (entity) =>
      entity.offset === 0n &&
      ((entity.entity.oneofKind === "mention" && Number(entity.entity.mention.userId) === bot.id) ||
        (entity.entity.oneofKind === "botCommand" && Number(entity.entity.botCommand.botUserId) === bot.id)),
  )
  if (leading) return { text, entities }
  const handle = `@${bot.username ?? bot.firstName ?? "bot"}`
  const shift = BigInt(handle.length + 1)
  return {
    text: `${handle} ${text}`,
    entities: {
      entities: [
        {
          type: MessageEntity_Type.MENTION,
          offset: 0n,
          length: BigInt(handle.length),
          entity: { oneofKind: "mention", mention: { userId: BigInt(bot.id) } },
        },
        ...(entities?.entities ?? []).map((entity) => ({ ...entity, offset: entity.offset + shift })),
      ],
    },
  }
}

/** True when a repeat has no run left after `now` (its until passed, or its count is used up). */
function repeatEnded(row: DbSchedule, runCount: number, now: Date): boolean {
  if (!row.rule) return false
  if (row.rule.count !== undefined && runCount >= row.rule.count) return true
  return nextRunAfter(row.rule, now.getTime()) === undefined
}

/**
 * Records how a run ended and what the schedule does next, then tells the owner's devices. Works from
 * the schedule as it is now, locked: an edit the owner made while the run was posting wins over the
 * run's own next step. Nothing is written when the lease was lost.
 */
export async function finishRun(
  row: DbSchedule,
  run: DbScheduleRun,
  outcome: Outcome,
  owner: string | null,
  now: Date,
): Promise<void> {
  const where = owner ? leased(row, owner) : eq(schedules.id, row.id)
  let notice: string | undefined
  const updated = await db.transaction(async (tx) => {
    const [current] = await tx.select().from(schedules).where(where).for("update").limit(1)
    if (!current) return undefined
    const edited = current.revision !== row.revision
    const oneOff = current.rule === null
    const base = { revision: sql`${schedules.revision} + 1`, updatedAt: now }
    const done = { state: scheduleStates.done, nextRunAt: null }
    let values: ScheduleChanges
    if (outcome.kind === "posted") {
      const runCount = current.runCount + 1
      const ended = oneOff ? !edited : repeatEnded(current, runCount, now)
      values = { ...base, runCount, consecutiveFailures: 0, ...(ended ? done : {}) }
    } else if (outcome.kind === "skipped") {
      const ended = oneOff ? !edited : repeatEnded(current, current.runCount, now)
      values = { ...base, ...(ended ? done : {}) }
    } else if (outcome.kind === "paused") {
      values = { ...base, state: scheduleStates.paused, pauseReason: outcome.pauseReason, nextRunAt: null }
      if (outcome.pauseReason !== schedulePauseReasons.ownerInactive) notice = pauseNotice(current, outcome.pauseReason)
    } else {
      const failures = current.consecutiveFailures + 1
      if (failures >= FAILURE_PAUSE_AT) {
        values = {
          ...base,
          consecutiveFailures: failures,
          state: scheduleStates.paused,
          pauseReason: schedulePauseReasons.failures,
          nextRunAt: null,
        }
        notice = pauseNotice(current, schedulePauseReasons.failures)
      } else if (!oneOff) {
        // A repeat waits for its next run, unless that was its last.
        values = { ...base, consecutiveFailures: failures, ...(repeatEnded(current, current.runCount, now) ? done : {}) }
        if (failures === FAILURE_NOTICE_AT) notice = `${scheduleLabel(current)} failed ${failures} times in a row.`
      } else {
        const retryAt = new Date(now.getTime() + Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** (failures - 1)))
        // A one-off tries again, unless the owner gave it a new time meanwhile.
        values = { ...base, consecutiveFailures: failures, ...(edited ? {} : { nextRunAt: retryAt }) }
        if (failures === FAILURE_NOTICE_AT) notice = `${scheduleLabel(current)} failed ${failures} times in a row.`
      }
    }
    const [next] = await tx.update(schedules).set(values).where(eq(schedules.id, current.id)).returning()
    const runValues =
      outcome.kind === "posted"
        ? { status: scheduleRunStatuses.posted, chatId: outcome.chatId, messageId: outcome.messageId, postedAt: now }
        : outcome.kind === "skipped"
          ? { status: scheduleRunStatuses.skipped, reason: outcome.reason }
          : outcome.kind === "paused"
            ? { status: scheduleRunStatuses.skipped, reason: outcome.runReason }
            : { status: scheduleRunStatuses.failed, reason: scheduleRunReasons.error }
    await tx.update(scheduleRuns).set(runValues).where(eq(scheduleRuns.id, run.id))
    return next
  })
  if (!updated) return
  await publishSchedule(updated)
  if (notice) await notifyOwner(updated, notice)
}

const scheduleLabel = (row: Pick<DbSchedule, "title" | "text">) => {
  const name = row.title ?? row.text ?? "Reminder"
  const short = Array.from(name.replace(/\s+/g, " ").trim())
  return `Your scheduled message “${short.length > 60 ? `${short.slice(0, 60).join("")}…` : short.join("")}”`
}

function pauseNotice(row: DbSchedule, reason: number): string {
  switch (reason) {
    case schedulePauseReasons.noAccess:
      return `${scheduleLabel(row)} is paused: you can no longer post in its chat.`
    case schedulePauseReasons.botUnavailable:
      return `${scheduleLabel(row)} is paused: you can no longer use the bot it addresses.`
    default:
      return `${scheduleLabel(row)} is paused after ${FAILURE_PAUSE_AT} failed runs in a row.`
  }
}

/** One message in the owner's own chat, notifying them like a reminder. */
async function notifyOwner(row: DbSchedule, text: string): Promise<void> {
  try {
    await sendMessage(
      {
        peerId: { type: { oneofKind: "user", user: { userId: BigInt(row.ownerUserId) } } },
        message: text,
        randomId: runRandomId(row.id, -row.revision),
        scheduled: { reminder: true },
      },
      ownerContext(row.ownerUserId),
    )
  } catch (error) {
    log.error("Failed to tell a schedule's owner about it", { error, scheduleId: row.id })
  }
}
