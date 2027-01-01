import { users } from "@in/server/db/schema/users"
import { sql } from "drizzle-orm"
import { bytea, index, integer, pgTable, timestamp, type AnyPgColumn } from "drizzle-orm/pg-core"

export const userSettings = pgTable("user_settings", {
  userId: integer("user_id")
    .primaryKey()
    .references((): AnyPgColumn => users.id),

  // General settings
  generalEncrypted: bytea("general_encrypted"),
  generalIv: bytea("general_iv"),
  generalTag: bytea("general_tag"),

  /**
   * When quiet (Zen or quiet hours) next starts or ends for this user, derived from the settings above
   * and the user's time zone. Only for finding whose phone badge to update; absent when nothing is set.
   */
  quietChangesAt: timestamp("quiet_changes_at", { mode: "date", precision: 3, withTimezone: true }),
}, (table) => [
  index("user_settings_quiet_changes_at_idx")
    .on(table.quietChangesAt)
    .where(sql`${table.quietChangesAt} IS NOT NULL`),
])

export type DbUserSettings = typeof userSettings.$inferSelect
export type DbNewUserSettings = typeof userSettings.$inferInsert
