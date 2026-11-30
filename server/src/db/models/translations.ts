import { MessageEntities } from "@inline-chat/protocol/core"
import { db } from "@in/server/db"
import type { ProcessedMessageTranslation } from "@in/server/db/models/messages"
import { messages, translations, type DbNewTranslation } from "@in/server/db/schema"
import { encrypt } from "@in/server/modules/encryption/encryption"
import { Encryption2 } from "@in/server/modules/encryption/encryption2"
import { and, eq, or, sql } from "drizzle-orm"

export const TranslationModel = {
  insertTranslations,
}

export type InputTranslation = Omit<ProcessedMessageTranslation, "id">
export type InsertTranslationsResult = {
  persistedTranslations: InputTranslation[]
  /** For messages that no longer exist. */
  skippedTranslations: InputTranslation[]
  /** Refused because a translation of a newer message revision is already stored. */
  staleTranslations: InputTranslation[]
}

/**
 * Insert translations into the database and encrypt them
 */
async function insertTranslations(inputTranslations: InputTranslation[]): Promise<InsertTranslationsResult> {
  if (inputTranslations.length === 0) {
    return {
      persistedTranslations: [],
      skippedTranslations: [],
      staleTranslations: [],
    }
  }

  // encrypt translations
  const dbNewTranslations: DbNewTranslation[] = inputTranslations.map((t) => {
    let encryptedTranslation = t.translation ? encrypt(t.translation) : null
    const entityBytes = t.entities ? MessageEntities.toBinary(t.entities) : null
    let encryptedEntities = entityBytes && entityBytes.byteLength > 0 ? Encryption2.encrypt(entityBytes) : null

    return {
      ...t,
      translation: encryptedTranslation?.encrypted,
      translationIv: encryptedTranslation?.iv,
      translationTag: encryptedTranslation?.authTag,

      entities: encryptedEntities,
    }
  })

  return await db.transaction(async (tx) => {
    const uniqueMessagePairs = Array.from(
      new Map(inputTranslations.map((translation) => [`${translation.chatId}:${translation.messageId}`, translation])).values(),
    )

    const existingMessages = await tx
      .select({
        chatId: messages.chatId,
        messageId: messages.messageId,
      })
      .from(messages)
      .where(
        or(
          ...uniqueMessagePairs.map((translation) =>
            and(eq(messages.chatId, translation.chatId), eq(messages.messageId, translation.messageId)),
          ),
        ),
      )
      .for("update")

    const existingMessageKeys = new Set(existingMessages.map((message) => `${message.chatId}:${message.messageId}`))

    const skippedTranslations = inputTranslations.filter(
      (translation) => !existingMessageKeys.has(`${translation.chatId}:${translation.messageId}`),
    )

    const dbTranslationsToPersist = dbNewTranslations.filter((translation) =>
      existingMessageKeys.has(`${translation.chatId}:${translation.messageId}`),
    )

    // Only rows the upsert actually wrote: a late job for an older message revision is refused
    // by the guard below and must not be reported (and returned to the client) as saved.
    let written: { chatId: number; messageId: number; language: string }[] = []
    if (dbTranslationsToPersist.length > 0) {
      written = await tx
        .insert(translations)
        .values(dbTranslationsToPersist)
        .onConflictDoUpdate({
          target: [translations.messageId, translations.chatId, translations.language],
          // Prevent late stale jobs from overwriting newer translations.
          setWhere: sql.raw(
            `excluded.${translations.msgRev.name} >= "message_translations"."${translations.msgRev.name}"`,
          ),
          set: {
            date: sql.raw(`excluded.${translations.date.name}`),
            msgRev: sql.raw(`excluded.${translations.msgRev.name}`),
            translation: sql.raw(`excluded.${translations.translation.name}`),
            translationIv: sql.raw(`excluded.${translations.translationIv.name}`),
            translationTag: sql.raw(`excluded.${translations.translationTag.name}`),
            entities: sql.raw(`excluded.${translations.entities.name}`),
          },
        })
        .returning({ chatId: translations.chatId, messageId: translations.messageId, language: translations.language })
    }
    const writtenKeys = new Set(written.map((row) => `${row.chatId}:${row.messageId}:${row.language}`))
    const persistedTranslations = inputTranslations.filter((translation) =>
      writtenKeys.has(`${translation.chatId}:${translation.messageId}:${translation.language}`),
    )
    const staleTranslations = inputTranslations.filter(
      (translation) =>
        existingMessageKeys.has(`${translation.chatId}:${translation.messageId}`) &&
        !writtenKeys.has(`${translation.chatId}:${translation.messageId}:${translation.language}`),
    )

    return {
      persistedTranslations,
      skippedTranslations,
      staleTranslations,
    }
  })
}
