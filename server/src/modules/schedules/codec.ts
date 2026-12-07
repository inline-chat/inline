import {
  AgentThreadContext,
  MessageEntities,
  RecurrenceFrequency,
  ScheduleScope,
  ScheduleState,
  SchedulePauseReason,
  ScheduleRunReason,
  ScheduleRunStatus,
  type Peer,
  type Recurrence,
  type Schedule,
  type ScheduleDelivery,
  type ScheduleRun,
} from "@inline-chat/protocol/core"
import type { DbChat } from "@in/server/db/schema"
import {
  scheduleStates,
  type DbSchedule,
  type DbScheduleRun,
  type ScheduleDeliveryRecord,
  type ScheduleRule,
  type ScheduleViaRecord,
} from "@in/server/db/schema/schedules"
import { encodeOutputPeerFromChat } from "@in/server/realtime/encoders/encodePeer"
import { RealtimeRpcError } from "@in/server/realtime/errors"

const FREQUENCIES: Record<ScheduleRule["frequency"], RecurrenceFrequency> = {
  hourly: RecurrenceFrequency.HOURLY,
  daily: RecurrenceFrequency.DAILY,
  weekly: RecurrenceFrequency.WEEKLY,
  monthly: RecurrenceFrequency.MONTHLY,
}

const MAX_THREAD_TITLE = 100

const seconds = (ms: number) => BigInt(Math.floor(ms / 1000))
export const fromSeconds = (value: bigint) => Number(value) * 1000

export function ruleFromProto(input: Recurrence, now: number): ScheduleRule {
  const frequency = (Object.keys(FREQUENCIES) as ScheduleRule["frequency"][]).find(
    (key) => FREQUENCIES[key] === input.frequency,
  )
  if (!frequency) throw RealtimeRpcError.BadRequestWithReason("repeat needs a frequency")
  return {
    frequency,
    interval: input.interval || 1,
    weekdays: [...new Set(input.weekdays)].sort((a, b) => a - b),
    monthDays: [...new Set(input.monthDays)].sort((a, b) => a - b),
    minuteOfDay: input.minuteOfDay,
    timeZone: input.timeZone,
    startAt: input.startDate !== undefined ? Math.max(fromSeconds(input.startDate), now) : now,
    ...(input.until !== undefined ? { until: fromSeconds(input.until) } : {}),
    ...(input.count !== undefined ? { count: input.count } : {}),
  }
}

export function ruleToProto(rule: ScheduleRule): Recurrence {
  return {
    frequency: FREQUENCIES[rule.frequency],
    interval: rule.interval,
    weekdays: rule.weekdays,
    monthDays: rule.monthDays,
    minuteOfDay: rule.minuteOfDay,
    timeZone: rule.timeZone,
    startDate: seconds(rule.startAt),
    until: rule.until !== undefined ? seconds(rule.until) : undefined,
    count: rule.count,
  }
}

export function deliveryFromProto(input: ScheduleDelivery | undefined): ScheduleDeliveryRecord {
  const botUserId = input?.botUserId !== undefined ? Number(input.botUserId) : undefined
  if (botUserId !== undefined && (!Number.isSafeInteger(botUserId) || botUserId <= 0)) {
    throw RealtimeRpcError.UserIdInvalid()
  }
  const bot = botUserId !== undefined ? { botUserId } : {}
  const mode = input?.mode
  if (!mode || mode.oneofKind === undefined || mode.oneofKind === "sameChat") return { mode: "sameChat", ...bot }
  const title = mode.newThread.title.trim()
  if (!title || Array.from(title).length > MAX_THREAD_TITLE) {
    throw RealtimeRpcError.BadRequestWithReason("new-thread runs need a title of up to 100 characters")
  }
  const context = mode.newThread.agentContext
  return {
    mode: "newThread",
    title,
    ...(context ? { agentContext: Buffer.from(AgentThreadContext.toBinary(context)).toString("base64") } : {}),
    ...bot,
  }
}

export function agentContextOf(delivery: ScheduleDeliveryRecord): AgentThreadContext | undefined {
  if (delivery.mode !== "newThread" || !delivery.agentContext) return undefined
  return AgentThreadContext.fromBinary(Buffer.from(delivery.agentContext, "base64"))
}

export function deliveryToProto(delivery: ScheduleDeliveryRecord): ScheduleDelivery {
  const botUserId = delivery.botUserId !== undefined ? BigInt(delivery.botUserId) : undefined
  if (delivery.mode === "sameChat") return { mode: { oneofKind: "sameChat", sameChat: {} }, botUserId }
  return {
    mode: { oneofKind: "newThread", newThread: { title: delivery.title, agentContext: agentContextOf(delivery) } },
    botUserId,
  }
}

export const entitiesFromBytes = (bytes: Buffer | null | undefined): MessageEntities | undefined =>
  bytes && bytes.length > 0 ? MessageEntities.fromBinary(bytes) : undefined

export const entitiesToBytes = (entities: MessageEntities | undefined): Buffer | null =>
  entities && entities.entities.length > 0 ? Buffer.from(MessageEntities.toBinary(entities)) : null

const viaToProto = (via: ScheduleViaRecord | null) => {
  if (!via) return undefined
  if ("app" in via) return { source: { oneofKind: "app" as const, app: via.app }, name: via.name }
  return { source: { oneofKind: "botUserId" as const, botUserId: BigInt(via.botUserId) }, name: via.name }
}

const withoutAgentContext = (delivery: ScheduleDelivery): ScheduleDelivery =>
  delivery.mode.oneofKind === "newThread"
    ? { ...delivery, mode: { oneofKind: "newThread", newThread: { title: delivery.mode.newThread.title } } }
    : delivery

const STATES: Record<number, ScheduleState> = {
  [scheduleStates.active]: ScheduleState.ACTIVE,
  [scheduleStates.paused]: ScheduleState.PAUSED,
  [scheduleStates.done]: ScheduleState.DONE,
}

/** `chat` is the schedule's chat, `forwardPeer` the forwarded message's chat as the viewer sees it. */
export function encodeSchedule(
  row: DbSchedule,
  input: { viewerId: number; chat: Pick<DbChat, "id" | "type" | "minUserId" | "maxUserId">; forwardPeer?: Peer },
): Schedule {
  const isOwner = row.ownerUserId === input.viewerId
  return {
    id: BigInt(row.id),
    peerId: encodeOutputPeerFromChat(input.chat, { currentUserId: input.viewerId }),
    ownerUserId: BigInt(row.ownerUserId),
    scope: row.scope === 1 ? ScheduleScope.PERSONAL : ScheduleScope.UNSPECIFIED,
    timing: {
      kind: row.rule
        ? { oneofKind: "repeat", repeat: ruleToProto(row.rule) }
        : { oneofKind: "at", at: seconds(row.runAt?.getTime() ?? 0) },
    },
    // An agent's instructions and how the schedule was made are the owner's to see.
    delivery: isOwner ? deliveryToProto(row.delivery) : withoutAgentContext(deliveryToProto(row.delivery)),
    text: row.text ?? undefined,
    entities: entitiesFromBytes(row.entities),
    // The forwarded message is the owner's; others see that a reminder exists, not what it is.
    forward:
      isOwner && row.forwardMessageId != null && input.forwardPeer
        ? { fromPeerId: input.forwardPeer, messageId: BigInt(row.forwardMessageId) }
        : undefined,
    replyToMsgId: isOwner && row.replyToMessageId != null ? BigInt(row.replyToMessageId) : undefined,
    silent: row.silent,
    title: row.title ?? undefined,
    state: STATES[row.state] ?? ScheduleState.UNSPECIFIED,
    pauseReason: row.pauseReason != null ? (row.pauseReason as SchedulePauseReason) : undefined,
    nextRunDate: row.nextRunAt ? seconds(row.nextRunAt.getTime()) : undefined,
    runCount: row.runCount,
    createdVia: isOwner ? viaToProto(row.createdVia) : undefined,
    revision: row.revision,
    date: seconds(row.date.getTime()),
  }
}

export function encodeScheduleRun(
  row: DbScheduleRun,
  input: { peer?: Peer; botReplied?: boolean },
): ScheduleRun {
  return {
    scheduleId: BigInt(row.scheduleId),
    occurrence: row.occurrence,
    dueDate: seconds(row.dueAt.getTime()),
    status: row.status as ScheduleRunStatus,
    reason: row.reason != null ? (row.reason as ScheduleRunReason) : undefined,
    postedDate: row.postedAt ? seconds(row.postedAt.getTime()) : undefined,
    peerId: input.peer,
    messageId: row.messageId != null ? BigInt(row.messageId) : undefined,
    missedCount: row.missedCount,
    botReplied: input.botReplied,
  }
}
