import { sql } from "drizzle-orm"
import {
  bigint,
  bigserial,
  index,
  integer,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  varchar,
} from "drizzle-orm/pg-core"
import { encryptedStrings, encryptedText } from "./encrypted"
import { files } from "./files"
import { documents, photos } from "./media"
import { users } from "./users"

const at = (name: string) => timestamp(name, { mode: "date", withTimezone: true, precision: 3 })

export const stickerPacks = pgTable(
  "sticker_packs",
  {
    /** Random positive int64. */
    id: bigint("id", { mode: "bigint" }).primaryKey(),
    /** Random too: the link opens the pack for whoever has it, so it must not be guessable. */
    slug: varchar("slug", { length: 16 }).notNull(),
    title: encryptedText("title", "stickerPacks.title", 64).notNull(),
    creatorId: integer("creator_id")
      .notNull()
      .references(() => users.id),
    version: integer("version").notNull().default(1),
    /** Lowercase name of the Telegram pack this one copies. Null for packs made here. */
    telegramName: varchar("telegram_name", { length: 64 }),
    sourceUrl: text("source_url"),
    /** When the creator said they made the stickers or may share them. */
    rightsConfirmedAt: at("rights_confirmed_at").notNull(),
    createdAt: at("created_at").defaultNow().notNull(),
    /** When its Telegram pack was last read. */
    refreshedAt: at("refreshed_at"),
    /** Deleted by its creator: gone from libraries, still shown in messages. */
    deletedAt: at("deleted_at"),
    /** Taken down: its files are no longer served, and its Telegram pack can't be imported again. */
    takenDownAt: at("taken_down_at"),
  },
  (table) => [
    uniqueIndex("sticker_packs_slug_unique").on(table.slug),
    uniqueIndex("sticker_packs_telegram_name_unique").on(table.telegramName),
    index("sticker_packs_creator_id_idx").on(table.creatorId),
  ],
)

export const stickers = pgTable(
  "stickers",
  {
    /** Random positive int64: whoever has it can send the sticker and load its file. */
    id: bigint("id", { mode: "bigint" }).primaryKey(),
    packId: bigint("pack_id", { mode: "bigint" })
      .notNull()
      .references(() => stickerPacks.id),
    /** Null once it left the pack. The row stays, because messages point at it. */
    position: integer("position"),
    emojis: encryptedStrings("emojis", "stickers.emojis").notNull(),
    keywords: encryptedStrings("keywords", "stickers.keywords").notNull(),

    state: text("state", { enum: ["pending", "ready", "failed"] }).notNull().default("pending"),
    attempts: integer("attempts").notNull().default(0),
    /** When a pending sticker may be tried next; moved ahead while a worker holds it. */
    dueAt: at("due_at").defaultNow().notNull(),
    leaseToken: uuid("lease_token"),
    /** What it is made from: a document the creator uploaded, or a file on Telegram. */
    sourceDocumentId: bigint("source_document_id", { mode: "number" }).references(() => documents.id),
    telegramFileId: text("telegram_file_id"),
    /** Telegram's lasting ID for the file, to match stickers when a pack is imported again. */
    telegramUniqueId: varchar("telegram_unique_id", { length: 64 }),

    // Set when ready
    format: text("format", { enum: ["still", "animated_webp", "lottie", "webm"] }),
    width: integer("width"),
    height: integer("height"),
    fileId: integer("file_id").references(() => files.id),
    /** Its still picture, which is what clients without packs show. */
    photoId: bigint("photo_id", { mode: "number" }).references(() => photos.id),

    createdAt: at("created_at").defaultNow().notNull(),
  },
  (table) => [
    index("stickers_pack_id_position_idx").on(table.packId, table.position),
    uniqueIndex("stickers_pack_id_telegram_unique_id_unique").on(table.packId, table.telegramUniqueId),
    index("stickers_due_at_idx").on(table.dueAt).where(sql`${table.state} = 'pending'`),
  ],
)

/** The packs in a user's library. */
export const userStickerPacks = pgTable(
  "user_sticker_packs",
  {
    userId: integer("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    packId: bigint("pack_id", { mode: "bigint" })
      .notNull()
      .references(() => stickerPacks.id),
    /** Lowest first. A pack added to the top goes one below the lowest. */
    position: integer("position").notNull(),
    addedAt: at("added_at").defaultNow().notNull(),
  },
  (table) => [
    primaryKey({ name: "user_sticker_packs_pkey", columns: [table.userId, table.packId] }),
    index("user_sticker_packs_pack_id_idx").on(table.packId),
  ],
)

/** A user's favorite and recently used stickers. */
export const userStickers = pgTable(
  "user_stickers",
  {
    userId: integer("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    stickerId: bigint("sticker_id", { mode: "bigint" })
      .notNull()
      .references(() => stickers.id),
    favoriteAt: at("favorite_at"),
    usedAt: at("used_at"),
  },
  (table) => [primaryKey({ name: "user_stickers_pkey", columns: [table.userId, table.stickerId] })],
)

export const stickerReports = pgTable(
  "sticker_reports",
  {
    id: bigserial("id", { mode: "bigint" }).primaryKey(),
    packId: bigint("pack_id", { mode: "bigint" })
      .notNull()
      .references(() => stickerPacks.id),
    userId: integer("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    reason: encryptedText("reason", "stickerReports.reason", 1000).notNull(),
    createdAt: at("created_at").defaultNow().notNull(),
  },
  (table) => [index("sticker_reports_pack_id_user_id_idx").on(table.packId, table.userId)],
)

export type DbStickerPack = typeof stickerPacks.$inferSelect
export type DbSticker = typeof stickers.$inferSelect
