import {
  ScheduleAction,
  type CreateScheduleInput,
  type CreateScheduleResult,
  type DeleteScheduleInput,
  type DeleteScheduleResult,
  type GetScheduleRunsInput,
  type GetScheduleRunsResult,
  type GetSchedulesInput,
  type GetSchedulesResult,
  type InputPeer,
  type Peer,
  type RunScheduleNowInput,
  type RunScheduleNowResult,
  type ScheduleTiming,
  type UpdateScheduleInput,
  type UpdateScheduleResult,
} from "@inline-chat/protocol/core"
import { db } from "@in/server/db"
import { ChatModel } from "@in/server/db/models/chats"
import { UsersModel } from "@in/server/db/models/users"
import { chats, members, messages, type DbChat } from "@in/server/db/schema"
import {
  scheduleRunStatuses,
  scheduleRuns,
  scheduleStates,
  schedules,
  scheduleRunReasons,
  type DbNewSchedule,
  type DbSchedule,
  type ScheduleDeliveryRecord,
  type ScheduleRule,
  type ScheduleViaRecord,
} from "@in/server/db/schema/schedules"
import { canMessageBot } from "@in/server/modules/agents/access"
import { resolveMessageVia } from "@in/server/modules/message/via"
import {
  deliveryFromProto,
  encodeScheduleRun,
  entitiesToBytes,
  fromSeconds,
  ruleFromProto,
} from "@in/server/modules/schedules/codec"
import { minimumGapMs, nextRunAfter, ruleProblem } from "@in/server/modules/schedules/recurrence"
import { botRepliedAfter, postRun, finishRun, runRandomId } from "@in/server/modules/schedules/runner"
import { encodeSchedules, publishSchedule, publishScheduleDeleted } from "@in/server/modules/schedules/updates"
import { encodeOutputPeerFromChat } from "@in/server/realtime/encoders/encodePeer"
import { RealtimeRpcError } from "@in/server/realtime/errors"
import { and, count, desc, eq, gt, inArray, isNotNull, isNull, lt, ne, or, sql } from "drizzle-orm"

/** Limits, in the spirit of Telegram (100 per chat), ChatGPT Tasks (hourly) and Slack (a year ahead). */
export const SCHEDULE_LIMITS = {
  pendingPerChat: 100,
  activeRepeatingPerUser: 25,
  /** Schedules an agent may create for one person in an hour. */
  agentCreatedPerHour: 10,
  /** Schedules one person may create in an hour, however they're made. */
  createdPerHour: 60,
  maxAheadMs: 366 * 24 * 60 * 60 * 1000,
  minRepeatGapMs: 60 * 60 * 1000,
  maxTextCharacters: 4096,
} as const

export type ScheduleCaller = { userId: number; isBot?: boolean }

const scheduleId = (value: bigint): number => {
  const id = Number(value)
  if (!Number.isSafeInteger(id) || id <= 0) throw RealtimeRpcError.BadRequestWithReason("unknown schedule")
  return id
}

const notFound = () => RealtimeRpcError.BadRequestWithReason("unknown schedule")

/**
 * Bots can't schedule messages in this version; agents schedule for a person through that person's
 * session. The account is checked when the session doesn't say.
 */
async function ensurePerson(caller: ScheduleCaller): Promise<void> {
  if (caller.isBot === true || (caller.isBot === undefined && (await isBotAccount(caller.userId)))) {
    throw RealtimeRpcError.BadRequestWithReason("bots can't schedule messages")
  }
}

async function isBotAccount(userId: number, known?: boolean): Promise<boolean> {
  if (known !== undefined) return known
  return (await UsersModel.getUserById(userId))?.bot === true
}

type Timing = { runAt: Date; rule: null } | { runAt: null; rule: ScheduleRule }

function timingFromProto(input: ScheduleTiming | undefined, now: number): Timing {
  const kind = input?.kind
  if (!kind || kind.oneofKind === undefined) throw RealtimeRpcError.BadRequestWithReason("a schedule needs a time")
  if (kind.oneofKind === "at") {
    const at = fromSeconds(kind.at)
    if (!Number.isFinite(at) || at <= now) throw RealtimeRpcError.BadRequestWithReason("the time has passed")
    if (at - now > SCHEDULE_LIMITS.maxAheadMs) throw RealtimeRpcError.BadRequestWithReason("at most a year ahead")
    return { runAt: new Date(at), rule: null }
  }
  const rule = ruleFromProto(kind.repeat, now)
  const problem = ruleProblem(rule)
  if (problem) throw RealtimeRpcError.BadRequestWithReason(`invalid repeat: ${problem}`)
  if (minimumGapMs(rule) < SCHEDULE_LIMITS.minRepeatGapMs) {
    throw RealtimeRpcError.BadRequestWithReason("repeats at most once an hour")
  }
  if (nextRunAfter(rule, now) === undefined) throw RealtimeRpcError.BadRequestWithReason("the repeat never runs")
  return { runAt: null, rule }
}

const nextRunFor = (timing: Timing, now: number): Date | null => {
  if (timing.rule) {
    const next = nextRunAfter(timing.rule, now)
    return next !== undefined ? new Date(next) : null
  }
  return timing.runAt
}

function validText(text: string | undefined): string | undefined {
  if (text === undefined) return undefined
  if (!text.trim()) throw RealtimeRpcError.BadRequestWithReason("the message is empty")
  if (Array.from(text).length > SCHEDULE_LIMITS.maxTextCharacters) {
    throw RealtimeRpcError.BadRequestWithReason("the message is too long")
  }
  return text
}

async function ensureBot(delivery: ScheduleDeliveryRecord, ownerId: number): Promise<void> {
  if (delivery.botUserId === undefined) return
  const bot = await UsersModel.getUserById(delivery.botUserId)
  if (!bot || bot.bot !== true || bot.deleted === true) throw RealtimeRpcError.UserIdInvalid()
  if (!(await canMessageBot(bot, ownerId))) throw RealtimeRpcError.BotAccessRequired()
}

const peerToInput = (peer: Peer): InputPeer => {
  switch (peer.type.oneofKind) {
    case "user":
      return { type: { oneofKind: "user", user: { userId: peer.type.user.userId } } }
    case "chat":
      return { type: { oneofKind: "chat", chat: { chatId: peer.type.chat.chatId } } }
    default:
      throw RealtimeRpcError.PeerIdInvalid()
  }
}

/** A forwarded message must be one the owner can read now. */
async function forwardSource(input: CreateScheduleInput, ownerId: number): Promise<{ chatId: number; messageId: number }> {
  const forward = input.forward!
  if (!forward.fromPeerId) throw RealtimeRpcError.PeerIdInvalid()
  const chat = await ChatModel.getAuthorizedChatFromInputPeer(peerToInput(forward.fromPeerId), { currentUserId: ownerId })
  const messageId = Number(forward.messageId)
  const [message] = await db
    .select({ id: messages.globalId })
    .from(messages)
    .where(and(eq(messages.chatId, chat.id), eq(messages.messageId, messageId)))
    .limit(1)
  if (!message) throw RealtimeRpcError.MessageIdInvalid()
  return { chatId: chat.id, messageId }
}

async function ensureLimits(ownerId: number, chatId: number, repeating: boolean): Promise<void> {
  const [perChat] = await db
    .select({ value: count() })
    .from(schedules)
    .where(and(eq(schedules.ownerUserId, ownerId), eq(schedules.chatId, chatId), ne(schedules.state, scheduleStates.done)))
  if ((perChat?.value ?? 0) >= SCHEDULE_LIMITS.pendingPerChat) {
    throw RealtimeRpcError.BadRequestWithReason("too many scheduled messages in this chat")
  }
  if (repeating) {
    const [active] = await db
      .select({ value: count() })
      .from(schedules)
      .where(
        and(eq(schedules.ownerUserId, ownerId), isNotNull(schedules.rule), eq(schedules.state, scheduleStates.active)),
      )
    if ((active?.value ?? 0) >= SCHEDULE_LIMITS.activeRepeatingPerUser) {
      throw RealtimeRpcError.BadRequestWithReason("too many repeating schedules")
    }
  }
}

/** Creation rate: per person in all, and lower for schedules an agent made. */
async function ensureCreateRate(ownerId: number, agentCreated: boolean): Promise<void> {
  const hourAgo = new Date(Date.now() - 60 * 60 * 1000)
  const [recent] = await db
    .select({
      all: count(),
      viaAgent: sql<number>`count(*) filter (where ${schedules.createdVia} is not null)`.mapWith(Number),
    })
    .from(schedules)
    .where(and(eq(schedules.ownerUserId, ownerId), gt(schedules.date, hourAgo)))
  if ((recent?.all ?? 0) >= SCHEDULE_LIMITS.createdPerHour) throw RealtimeRpcError.RateLimit(60 * 60)
  if (agentCreated && (recent?.viaAgent ?? 0) >= SCHEDULE_LIMITS.agentCreatedPerHour) {
    throw RealtimeRpcError.RateLimit(60 * 60)
  }
}

export async function createSchedule(input: CreateScheduleInput, caller: ScheduleCaller): Promise<CreateScheduleResult> {
  await ensurePerson(caller)
  const ownerId = caller.userId
  const now = Date.now()
  if (!input.peerId) throw RealtimeRpcError.PeerIdInvalid()
  if (input.randomId === 0n) throw RealtimeRpcError.BadRequestWithReason("randomId is required")

  const [existing] = await db
    .select()
    .from(schedules)
    .where(and(eq(schedules.ownerUserId, ownerId), eq(schedules.randomId, input.randomId)))
    .limit(1)
  if (existing) return { schedule: (await encodeSchedules([existing], ownerId))[0]! }

  const chat = await ChatModel.getAuthorizedChatFromInputPeer(input.peerId, { currentUserId: ownerId })
  const text = validText(input.text)
  if ((text === undefined) === (input.forward === undefined)) {
    throw RealtimeRpcError.BadRequestWithReason("a schedule posts either text or a forward")
  }
  const timing = timingFromProto(input.timing, now)
  const delivery = deliveryFromProto(input.delivery)
  await ensureBot(delivery, ownerId)
  const forward = input.forward ? await forwardSource(input, ownerId) : undefined
  const via = await resolveMessageVia({
    via: input.via,
    currentUserId: ownerId,
    senderIsBot: () => isBotAccount(ownerId, caller.isBot),
  })
  const createdVia: ScheduleViaRecord | null = via.viaApp
    ? { app: via.viaApp }
    : via.viaBotUserId
      ? { botUserId: via.viaBotUserId, ...(via.viaName ? { name: via.viaName } : {}) }
      : null
  await ensureLimits(ownerId, chat.id, timing.rule !== null)
  await ensureCreateRate(ownerId, createdVia !== null)

  const values: DbNewSchedule = {
    ownerUserId: ownerId,
    chatId: chat.id,
    runAt: timing.runAt,
    rule: timing.rule,
    delivery,
    text: text ?? null,
    entities: text !== undefined ? entitiesToBytes(input.entities) : null,
    forwardFromChatId: forward?.chatId ?? null,
    forwardMessageId: forward?.messageId ?? null,
    replyToMessageId: input.replyToMsgId !== undefined ? Number(input.replyToMsgId) : null,
    silent: input.silent,
    title: input.title?.trim() ? input.title.trim() : null,
    createdVia,
    randomId: input.randomId,
    nextRunAt: nextRunFor(timing, now),
  }
  const [row] = await db.insert(schedules).values(values).onConflictDoNothing().returning()
  const saved =
    row ??
    (
      await db
        .select()
        .from(schedules)
        .where(and(eq(schedules.ownerUserId, ownerId), eq(schedules.randomId, input.randomId)))
        .limit(1)
    )[0]
  if (!saved) throw RealtimeRpcError.InternalError()
  if (row) await publishSchedule(row)
  return { schedule: (await encodeSchedules([saved], ownerId))[0]! }
}

async function loadSchedule(id: number): Promise<DbSchedule> {
  const [row] = await db.select().from(schedules).where(eq(schedules.id, id)).limit(1)
  if (!row) throw notFound()
  return row
}

/** Others may see a schedule only when it repeats into a chat they can open. */
async function ensureCanSee(row: DbSchedule, userId: number): Promise<DbChat> {
  const chat = await ChatModel.getAuthorizedChatFromInputPeer(
    { type: { oneofKind: "chat", chat: { chatId: BigInt(row.chatId) } } },
    { currentUserId: userId },
  ).catch(() => {
    throw notFound()
  })
  if (row.ownerUserId !== userId && row.rule === null) throw notFound()
  return chat
}

/** The owner, or an admin of the space the chat is in, for someone else's repeating schedule. */
async function ensureCanModerate(row: DbSchedule, userId: number): Promise<void> {
  if (row.ownerUserId === userId) return
  const chat = await ensureCanSee(row, userId)
  if (chat.spaceId == null) throw notFound()
  const [member] = await db
    .select({ role: members.role })
    .from(members)
    .where(and(eq(members.spaceId, chat.spaceId), eq(members.userId, userId)))
    .limit(1)
  if (!member || (member.role !== "owner" && member.role !== "admin")) throw RealtimeRpcError.SpaceAdminRequired()
}

export async function updateSchedule(input: UpdateScheduleInput, caller: ScheduleCaller): Promise<UpdateScheduleResult> {
  await ensurePerson(caller)
  const row = await loadSchedule(scheduleId(input.scheduleId))
  const isOwner = row.ownerUserId === caller.userId
  const editsContent =
    input.timing !== undefined ||
    input.delivery !== undefined ||
    input.text !== undefined ||
    input.entities !== undefined ||
    input.silent !== undefined ||
    input.title !== undefined
  // Admins may only pause another person's schedule.
  if (!isOwner && (editsContent || input.action !== ScheduleAction.PAUSE)) throw notFound()
  await ensureCanModerate(row, caller.userId)
  if (input.revision !== row.revision) throw RealtimeRpcError.BadRequestWithReason("the schedule changed; reload it")
  if (row.state === scheduleStates.done && !input.timing) {
    throw RealtimeRpcError.BadRequestWithReason("the schedule has finished")
  }

  const now = Date.now()
  const changes: Partial<DbNewSchedule> = {}
  let timing: Timing | undefined
  if (input.timing) {
    timing = timingFromProto(input.timing, now)
    changes.runAt = timing.runAt
    changes.rule = timing.rule
  }
  if (input.delivery) {
    changes.delivery = deliveryFromProto(input.delivery)
    await ensureBot(changes.delivery, row.ownerUserId)
  }
  if (input.text !== undefined) {
    if (row.forwardMessageId != null) throw RealtimeRpcError.BadRequestWithReason("a reminder's message can't change")
    changes.text = validText(input.text)
  }
  if (input.entities !== undefined) changes.entities = entitiesToBytes(input.entities)
  if (input.silent !== undefined) changes.silent = input.silent
  if (input.title !== undefined) changes.title = input.title.trim() ? input.title.trim() : null

  const effectiveTiming: Timing =
    timing ?? (row.rule ? { runAt: null, rule: row.rule } : { runAt: row.runAt!, rule: null })
  let skipped: { dueAt: Date } | undefined
  switch (input.action) {
    case ScheduleAction.PAUSE:
      changes.state = scheduleStates.paused
      changes.pauseReason = null
      changes.nextRunAt = null
      break
    case ScheduleAction.RESUME:
      changes.state = scheduleStates.active
      changes.pauseReason = null
      changes.consecutiveFailures = 0
      // A one-off whose time passed while paused runs now.
      changes.nextRunAt = effectiveTiming.rule
        ? nextRunFor(effectiveTiming, now)
        : new Date(Math.max(effectiveTiming.runAt.getTime(), now))
      break
    case ScheduleAction.SKIP_NEXT: {
      if (!effectiveTiming.rule || !row.nextRunAt || row.state !== scheduleStates.active) {
        throw RealtimeRpcError.BadRequestWithReason("only an active repeat can skip a run")
      }
      const next = nextRunAfter(effectiveTiming.rule, row.nextRunAt.getTime())
      skipped = { dueAt: row.nextRunAt }
      changes.nextRunAt = next !== undefined ? new Date(next) : null
      if (next === undefined) changes.state = scheduleStates.done
      break
    }
    default:
      if (timing) {
        changes.state = scheduleStates.active
        changes.pauseReason = null
        changes.nextRunAt = nextRunFor(timing, now)
      }
  }
  // Becoming an active repeat counts toward the cap, whether by resuming one or by an edit.
  const activeRepeatBefore = row.rule !== null && row.state === scheduleStates.active
  const activeRepeatAfter = effectiveTiming.rule !== null && (changes.state ?? row.state) === scheduleStates.active
  if (activeRepeatAfter && !activeRepeatBefore) await ensureLimits(row.ownerUserId, row.chatId, true)

  const updated = await db.transaction(async (tx) => {
    if (skipped) {
      const [last] = await tx
        .select({ occurrence: scheduleRuns.occurrence })
        .from(scheduleRuns)
        .where(eq(scheduleRuns.scheduleId, row.id))
        .orderBy(desc(scheduleRuns.occurrence))
        .limit(1)
      const occurrence = (last?.occurrence ?? 0) + 1
      await tx.insert(scheduleRuns).values({
        scheduleId: row.id,
        occurrence,
        dueAt: skipped.dueAt,
        status: scheduleRunStatuses.skipped,
        reason: scheduleRunReasons.skippedByOwner,
        randomId: runRandomId(row.id, occurrence),
      })
    }
    const [next] = await tx
      .update(schedules)
      .set({ ...changes, revision: sql`${schedules.revision} + 1`, updatedAt: new Date() })
      .where(and(eq(schedules.id, row.id), eq(schedules.revision, row.revision)))
      .returning()
    if (!next) throw RealtimeRpcError.BadRequestWithReason("the schedule changed; reload it")
    return next
  })
  await publishSchedule(updated)
  return { schedule: (await encodeSchedules([updated], caller.userId))[0]! }
}

export async function deleteSchedule(input: DeleteScheduleInput, caller: ScheduleCaller): Promise<DeleteScheduleResult> {
  await ensurePerson(caller)
  const row = await loadSchedule(scheduleId(input.scheduleId))
  await ensureCanModerate(row, caller.userId)
  const deleted = await db.delete(schedules).where(eq(schedules.id, row.id)).returning({ id: schedules.id })
  if (deleted.length > 0) await publishScheduleDeleted(row.ownerUserId, row.id)
  return {}
}

export async function getSchedules(input: GetSchedulesInput, caller: ScheduleCaller): Promise<GetSchedulesResult> {
  const states = input.includeDone
    ? [scheduleStates.active, scheduleStates.paused, scheduleStates.done]
    : [scheduleStates.active, scheduleStates.paused]
  if (!input.peerId) {
    const rows = await db
      .select()
      .from(schedules)
      .where(and(eq(schedules.ownerUserId, caller.userId), inArray(schedules.state, states)))
      .orderBy(schedules.nextRunAt)
      .limit(500)
    return { schedules: await encodeSchedules(rows, caller.userId) }
  }
  const chat = await ChatModel.getAuthorizedChatFromInputPeer(input.peerId, { currentUserId: caller.userId })
  const rows = await db
    .select()
    .from(schedules)
    .where(
      and(
        eq(schedules.chatId, chat.id),
        inArray(schedules.state, states),
        or(eq(schedules.ownerUserId, caller.userId), isNotNull(schedules.rule)),
      ),
    )
    .orderBy(schedules.nextRunAt)
    .limit(200)
  return { schedules: await encodeSchedules(rows, caller.userId) }
}

/** Posts one run now. A repeat keeps its next time; a one-off is done once it posts. */
export async function runScheduleNow(input: RunScheduleNowInput, caller: ScheduleCaller): Promise<RunScheduleNowResult> {
  await ensurePerson(caller)
  const row = await loadSchedule(scheduleId(input.scheduleId))
  if (row.ownerUserId !== caller.userId) throw notFound()
  if (row.state === scheduleStates.done) throw RealtimeRpcError.BadRequestWithReason("the schedule has finished")
  const now = new Date()
  // Take the lease so the worker can't run it at the same moment.
  const [claimed] = await db
    .update(schedules)
    .set({ leaseOwner: `manual-${row.id}-${now.getTime()}`.slice(0, 36), leaseUntil: new Date(now.getTime() + 60_000) })
    .where(and(eq(schedules.id, row.id), or(isNull(schedules.leaseUntil), lt(schedules.leaseUntil, now))))
    .returning()
  if (!claimed) throw RealtimeRpcError.BadRequestWithReason("the schedule is running")
  try {
    const run = await db.transaction(async (tx) => {
      const [last] = await tx
        .select({ occurrence: scheduleRuns.occurrence })
        .from(scheduleRuns)
        .where(eq(scheduleRuns.scheduleId, row.id))
        .orderBy(desc(scheduleRuns.occurrence))
        .limit(1)
      const occurrence = (last?.occurrence ?? 0) + 1
      const [inserted] = await tx
        .insert(scheduleRuns)
        .values({ scheduleId: row.id, occurrence, dueAt: now, randomId: runRandomId(row.id, occurrence) })
        .returning()
      return inserted!
    })
    const outcome = await postRun(claimed, run, { manual: true })
    await finishRun(claimed, run, outcome, claimed.leaseOwner, new Date())
  } finally {
    await db
      .update(schedules)
      .set({ leaseOwner: null, leaseUntil: null })
      .where(and(eq(schedules.id, row.id), eq(schedules.leaseOwner, claimed.leaseOwner!)))
  }
  const fresh = await loadSchedule(row.id)
  return { schedule: (await encodeSchedules([fresh], caller.userId))[0]! }
}

export async function getScheduleRuns(input: GetScheduleRunsInput, caller: ScheduleCaller): Promise<GetScheduleRunsResult> {
  const row = await loadSchedule(scheduleId(input.scheduleId))
  if (row.ownerUserId !== caller.userId) await ensureCanSee(row, caller.userId)
  const limit = Math.min(Math.max(input.limit ?? 20, 1), 100)
  const runs = await db
    .select()
    .from(scheduleRuns)
    .where(
      and(
        eq(scheduleRuns.scheduleId, row.id),
        input.beforeOccurrence !== undefined ? lt(scheduleRuns.occurrence, input.beforeOccurrence) : undefined,
      ),
    )
    .orderBy(desc(scheduleRuns.occurrence))
    .limit(limit)
  const chatIds = [...new Set(runs.flatMap((run) => (run.chatId != null ? [run.chatId] : [])))]
  const refs = chatIds.length
    ? await db
        .select({ id: chats.id, type: chats.type, minUserId: chats.minUserId, maxUserId: chats.maxUserId })
        .from(chats)
        .where(inArray(chats.id, chatIds))
    : []
  const byId = new Map(refs.map((chat) => [chat.id, chat]))
  const botUserId = row.delivery.botUserId
  const isOwner = row.ownerUserId === caller.userId
  return {
    runs: await Promise.all(
      runs.map(async (run) => {
        // Others see where a run posted only when it's the chat they opened, not the owner's run threads.
        if (!isOwner && run.chatId !== row.chatId) {
          return encodeScheduleRun({ ...run, chatId: null, messageId: null, reservedChatId: null }, {})
        }
        const chat = run.chatId != null ? byId.get(run.chatId) : undefined
        const botReplied =
          botUserId !== undefined && run.chatId != null && run.messageId != null
            ? await botRepliedAfter(run.chatId, run.messageId, botUserId)
            : undefined
        return encodeScheduleRun(run, {
          peer: chat ? encodeOutputPeerFromChat(chat, { currentUserId: caller.userId }) : undefined,
          botReplied,
        })
      }),
    ),
  }
}
