import { boolean, foreignKey, index, integer, pgTable, primaryKey } from "drizzle-orm/pg-core"
import { chats } from "./chats"
import { messages } from "./messages"
import { users } from "./users"

// No message FK: deleting a target must not rewind the actor's explicit cursor.
export const acknowledgements = pgTable("chat_acknowledgements", {
  chatId: integer("chat_id").notNull().references(() => chats.id, { onDelete: "cascade" }),
  userId: integer("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  maxId: integer("max_id").notNull(),
  revision: integer("revision").notNull().default(0),
  cleared: boolean("cleared").notNull().default(false),
}, table => [
  primaryKey({ columns: [table.chatId, table.userId] }),
  index("chat_acknowledgements_user_id_idx").on(table.userId),
])

// Each message owns its ACKs. Retain the last clear until message deletion so
// an offline retry cannot reinsert an ACK after the user has undone it.
export const messageAcknowledgements = pgTable("message_acknowledgements", {
  chatId: integer("chat_id").notNull(),
  messageId: integer("message_id").notNull(),
  userId: integer("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  revision: integer("revision").notNull(),
  cleared: boolean("cleared").notNull(),
}, table => [
  primaryKey({ name: "message_acknowledgements_pk", columns: [table.chatId, table.messageId, table.userId] }),
  foreignKey({
    name: "message_acknowledgements_message_fk",
    columns: [table.chatId, table.messageId],
    foreignColumns: [messages.chatId, messages.messageId],
  }).onDelete("cascade"),
  index("message_acknowledgements_user_id_idx").on(table.userId),
])
