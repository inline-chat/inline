import { bigint, index, integer, pgTable, primaryKey, text, timestamp, varchar } from "drizzle-orm/pg-core"
import { alwaysEncryptedText } from "./encrypted"
import { videos } from "./media"
import { users } from "./users"

const at = (name: string) => timestamp(name, { mode: "date", withTimezone: true, precision: 3 })

/** Silent, looping videos that people keep or Inline publishes. */
export const gifs = pgTable("gifs", {
  /** Random positive int64: whoever has it can send the GIF and load its files. */
  id: bigint("id", { mode: "bigint" }).primaryKey(),
  videoId: bigint("video_id", { mode: "number" })
    .notNull()
    .unique("gifs_video_id_unique")
    .references(() => videos.id),
  /** The site it was copied from, such as "klipy". Null for someone's own file. */
  provider: varchar("provider", { length: 32 }),
  /** The site's own ID for it. Encrypted, because with a message that has the GIF it says what was sent. */
  providerId: alwaysEncryptedText("provider_id", "gifs.providerId"),
  createdAt: at("created_at").defaultNow().notNull(),
})

/** The GIFs a user saved or sent. */
export const savedGifs = pgTable(
  "saved_gifs",
  {
    userId: integer("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    gifId: bigint("gif_id", { mode: "bigint" })
      .notNull()
      .references(() => gifs.id),
    /** When it was last saved or sent. */
    usedAt: at("used_at").defaultNow().notNull(),
  },
  (table) => [primaryKey({ name: "saved_gifs_pkey", columns: [table.userId, table.gifId] })],
)

/** The GIFs Inline publishes to everyone. */
export const libraryGifs = pgTable(
  "library_gifs",
  {
    gifId: bigint("gif_id", { mode: "bigint" })
      .primaryKey()
      .references(() => gifs.id),
    title: varchar("title", { length: 100 }).notNull(),
    keywords: text("keywords").array().notNull().default([]),
    /** The words of the title and keywords, each after a space, as `searchWords` makes them. */
    searchText: text("search_text").notNull(),
    addedBy: integer("added_by")
      .notNull()
      .references(() => users.id),
    /** Null while it waits for review. */
    publishedAt: at("published_at"),
    createdAt: at("created_at").defaultNow().notNull(),
  },
  (table) => [index("library_gifs_published_at_idx").on(table.publishedAt)],
)

export type DbGif = typeof gifs.$inferSelect
