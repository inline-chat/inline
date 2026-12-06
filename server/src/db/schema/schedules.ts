import { sql } from "drizzle-orm"
import {
  bigint,
  bigserial,
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  smallint,
  timestamp,
  unique,
  varchar,
} from "drizzle-orm/pg-core"
import { encryptedBytes, encryptedText } from "./encrypted"
import { chats } from "./chats"
import { users } from "./users"

/** Stored form of `Recurrence` (see modules/schedules/recurrence). Times are Unix milliseconds. */
export type ScheduleRule = {
  frequency: "hourly" | "daily" | "weekly" | "monthly"
  interval: number
  weekdays: number[]
  monthDays: number[]
  minuteOfDay: number
  timeZone: string
  startAt: number
  until?: number
  count?: number
}

/** Stored form of `ScheduleDelivery`. The Agent context is the proto's bytes, base64. */
export type ScheduleDeliveryRecord =
  | { mode: "sameChat"; botUserId?: number }
  | { mode: "newThread"; title: string; agentContext?: string; botUserId?: number }

export type ScheduleViaRecord = { app: string; name?: string } | { botUserId: number; name?: string }

export const scheduleStates = { active: 1, paused: 2, done: 3 } as const
export const schedulePauseReasons = { noAccess: 1, botUnavailable: 2, failures: 3, ownerInactive: 4 } as const
export const scheduleRunStatuses = { pending: 0, posted: 1, skipped: 2, failed: 3 } as const
export const scheduleRunReasons = {
  botOffline: 1,
  noAccess: 2,
  botUnavailable: 3,
  error: 4,
  skippedByOwner: 5,
} as const

/**
 * A message the server posts as its owner, once (`run_at`) or on a calendar rule (`rule`).
 * `next_run_at` is the due time the worker polls; a `lease_until` in the future means a worker
 * holds the row. Content columns are encrypted like messages.
 */
export const schedules = pgTable(
  "schedules",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    ownerUserId: integer("owner_user_id")
      .notNull()
      .references(() => users.id),
    /** Deleting a chat deletes the schedules that post into it. */
    chatId: integer("chat_id")
      .notNull()
      .references(() => chats.id, { onDelete: "cascade" }),
    scope: smallint("scope").notNull().default(1),
    runAt: timestamp("run_at", { mode: "date", precision: 3 }),
    rule: jsonb("rule").$type<ScheduleRule>(),
    delivery: jsonb("delivery").$type<ScheduleDeliveryRecord>().notNull(),
    text: encryptedText("text_encrypted", "schedules.text"),
    entities: encryptedBytes("entities_encrypted", "schedules.entities"),
    forwardFromChatId: integer("forward_from_chat_id"),
    forwardMessageId: integer("forward_message_id"),
    replyToMessageId: integer("reply_to_message_id"),
    silent: boolean("silent").notNull().default(false),
    title: encryptedText("title_encrypted", "schedules.title", 150),
    createdVia: jsonb("created_via").$type<ScheduleViaRecord>(),
    randomId: bigint("random_id", { mode: "bigint" }).notNull(),
    state: smallint("state").notNull().default(scheduleStates.active),
    pauseReason: smallint("pause_reason"),
    nextRunAt: timestamp("next_run_at", { mode: "date", precision: 3 }),
    runCount: integer("run_count").notNull().default(0),
    consecutiveFailures: integer("consecutive_failures").notNull().default(0),
    revision: integer("revision").notNull().default(1),
    leaseOwner: varchar("lease_owner", { length: 36 }),
    leaseUntil: timestamp("lease_until", { mode: "date", precision: 3 }),
    date: timestamp("date", { mode: "date", precision: 3 }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { mode: "date", precision: 3 }).defaultNow().notNull(),
  },
  (table) => [
    unique("schedules_owner_random_id_unique").on(table.ownerUserId, table.randomId),
    index("schedules_due_idx").on(table.nextRunAt).where(sql`${table.state} = 1`),
    index("schedules_chat_idx").on(table.chatId),
    index("schedules_owner_idx").on(table.ownerUserId),
    check("schedules_one_timing", sql`(${table.runAt} IS NULL) <> (${table.rule} IS NULL)`),
    check(
      "schedules_one_content",
      sql`(${table.text} IS NULL) <> (${table.forwardMessageId} IS NULL) AND (${table.forwardMessageId} IS NULL) = (${table.forwardFromChatId} IS NULL)`,
    ),
  ],
)

export type DbSchedule = typeof schedules.$inferSelect
export type DbNewSchedule = typeof schedules.$inferInsert

/**
 * One row per run, written before the run posts. The unique occurrence keeps a run from posting
 * twice across workers or restarts, and `random_id` makes the send itself idempotent.
 */
export const scheduleRuns = pgTable(
  "schedule_runs",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    scheduleId: bigint("schedule_id", { mode: "number" })
      .notNull()
      .references(() => schedules.id, { onDelete: "cascade" }),
    occurrence: integer("occurrence").notNull(),
    dueAt: timestamp("due_at", { mode: "date", precision: 3 }).notNull(),
    status: smallint("status").notNull().default(scheduleRunStatuses.pending),
    reason: smallint("reason"),
    randomId: bigint("random_id", { mode: "bigint" }).notNull(),
    /** New-thread runs: the chat id reserved before creating the thread, so a retry finds it. */
    reservedChatId: integer("reserved_chat_id"),
    chatId: integer("chat_id"),
    messageId: integer("message_id"),
    postedAt: timestamp("posted_at", { mode: "date", precision: 3 }),
    missedCount: integer("missed_count").notNull().default(0),
    date: timestamp("date", { mode: "date", precision: 3 }).defaultNow().notNull(),
  },
  (table) => [
    unique("schedule_runs_occurrence_unique").on(table.scheduleId, table.occurrence),
    index("schedule_runs_pending_idx").on(table.scheduleId).where(sql`${table.status} = 0`),
  ],
)

export type DbScheduleRun = typeof scheduleRuns.$inferSelect
