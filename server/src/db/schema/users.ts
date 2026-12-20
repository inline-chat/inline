import { eq, isNull, or, SQL, sql } from "drizzle-orm"
import {
  integer,
  pgTable,
  text,
  uniqueIndex,
  index,
  varchar,
  boolean,
  timestamp,
  bigint,
  type AnyPgColumn,
} from "drizzle-orm/pg-core"
import { pgSequence } from "drizzle-orm/pg-core"
import { files, type DbFile } from "./files"
import { photos } from "./media"
import { encryptedBytes } from "./encrypted"
import { relations } from "drizzle-orm/_relations"

// custom lower function
export function lower(email: AnyPgColumn): SQL {
  return sql`lower(${email})`
}

// Sequence with params
export const userIdSequence = pgSequence("user_id", {
  startWith: 1000,
  minValue: 1000,
  cycle: false,
  cache: 100,
  increment: 3,
})

export const users = pgTable(
  "users",
  {
    id: integer("id")
      .default(sql`nextval('user_id')`)
      .primaryKey(),
    email: varchar("email", { length: 256 }).unique(),
    phoneNumber: varchar("phone_number", { length: 15 }).unique(),
    emailVerified: boolean("email_verified"),
    phoneVerified: boolean("phone_verified"),
    firstName: varchar("first_name", { length: 256 }),
    lastName: varchar("last_name", { length: 256 }),
    bio: text("bio"),
    username: varchar("username", { length: 256 }),
    deleted: boolean("deleted"),
    online: boolean("online").default(false).notNull(),
    lastOnline: timestamp("last_online", { mode: "date", precision: 3 }),
    /** Whether an Apple Focus silences the user's notifications, as last reported. */
    focused: boolean("focused"),
    focusUpdatedAt: timestamp("focus_updated_at", { mode: "date", precision: 3 }),
    date: timestamp("date", { mode: "date", precision: 3 }).defaultNow(),
    /** The current photo's original. Kept for legacy encodes; photoId names the photo. */
    photoFileId: integer("photo_file_id").references((): AnyPgColumn => files.id),
    /**
     * The current profile photo: a square graph of the original "f" plus "a" 160, "c" 320 and
     * "d" 800. Clients download sizes by (peer, photoId, size), so no size identity lives here.
     */
    photoId: bigint("photo_id", { mode: "number" }).references((): AnyPgColumn => photos.id),
    /** Copy of the photo's stripped bytes, which every user object carries, so loaders need no join. */
    photoStripped: encryptedBytes("photo_stripped", "user.photo_stripped"),
    /** Copy of the photo's `transparent`, for the same reason. */
    photoTransparent: boolean("photo_transparent"),
    pendingSetup: boolean("pending_setup").default(false),
    timeZone: varchar("time_zone", { length: 256 }),
    shareTimeZone: boolean("share_time_zone").default(true).notNull(),
    appearInGlobalSearch: boolean("appear_in_global_search").default(true).notNull(),
    // Server-controlled entitlement derived from billing_subscriptions; never client-set.
    isPro: boolean("is_pro").default(false).notNull(),
    /** Public badge next to the name: pro | believer (from the personal plan, derived with `isPro`). Null: none. */
    badge: varchar("badge", { length: 16 }),

    /** Next monotonic thread number available in this user's scope. */
    nextThreadNumber: integer("next_thread_number").default(1).notNull(),

    // bot
    bot: boolean("bot").default(false),
    botCreatorId: integer("bot_creator_id").references((): AnyPgColumn => users.id),

    /**
     * Sequence of the updates for the user-bucket.
     *
     * Nullable to allow lazy initialization from existing rows in `updates` after deployments that add this column.
     */
    updateSeq: integer("update_seq").default(0),

    /** Date of the last user-bucket update */
    lastUpdateDate: timestamp("last_update_date", { mode: "date", precision: 3 }),
  },
  (table) => ({
    users_username_unique: uniqueIndex("users_username_unique").on(lower(table.username)),
    /** A person's bots: contacts, reach and owner read access. */
    botCreatorIdIndex: index("users_bot_creator_id_idx")
      .on(table.botCreatorId)
      .where(sql`${table.botCreatorId} is not null`),
  }),
)

// Add relationships
export const usersRelations = relations(users, ({ one }) => ({
  photo: one(files, {
    fields: [users.photoFileId],
    references: [files.id],
  }),
}))

export function userNotDeleted(): SQL {
  return or(isNull(users.deleted), eq(users.deleted, false)) as SQL
}

type DbUserRow = typeof users.$inferSelect
export type DbUser = Omit<DbUserRow, "shareTimeZone" | "appearInGlobalSearch" | "isPro" | "badge"> & {
  /** Optional only for legacy in-memory fixtures; persisted rows always provide it. */
  shareTimeZone?: boolean
  /** Optional only for legacy in-memory fixtures; persisted rows always provide it. */
  appearInGlobalSearch?: boolean
  /** Optional only for legacy in-memory fixtures; persisted rows always provide it. */
  isPro?: boolean
  /** Optional only for legacy in-memory fixtures; persisted rows always provide it. */
  badge?: string | null
}
export type DbUserWithPhoto = DbUser & { photo?: (DbFile & { thumbs?: DbFile[] | null }) | null }
export type DbUserWithProfile = DbUser & {
  photoFile: DbFile | undefined | null
}
export type DbNewUser = typeof users.$inferInsert
