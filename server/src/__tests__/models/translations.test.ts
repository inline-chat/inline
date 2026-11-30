import { describe, expect, test } from "bun:test"
import { db, schema } from "@in/server/db"
import { TranslationModel, type InputTranslation } from "@in/server/db/models/translations"
import { decrypt } from "@in/server/modules/encryption/encryption"
import { eq, and } from "drizzle-orm"
import { setupTestLifecycle, testUtils } from "../setup"

describe("TranslationModel.insertTranslations", () => {
  setupTestLifecycle()

  test("skips translations whose source messages were deleted without failing the batch", async () => {
    const user = await testUtils.createUser("translations@test.com")
    const chat = await testUtils.createTestChat()

    await testUtils.createTestMessage({
      messageId: 1,
      chatId: chat.id,
      fromId: user.id,
      text: "hello",
    })

    await testUtils.createTestMessage({
      messageId: 2,
      chatId: chat.id,
      fromId: user.id,
      text: "goodbye",
    })

    await db
      .delete(schema.messages)
      .where(and(eq(schema.messages.chatId, chat.id), eq(schema.messages.messageId, 2)))

    const inputTranslations: InputTranslation[] = [
      {
        chatId: chat.id,
        messageId: 1,
        translation: "hola",
        entities: null,
        language: "es",
        date: new Date(),
        msgRev: 0,
      },
      {
        chatId: chat.id,
        messageId: 2,
        translation: "adios",
        entities: null,
        language: "es",
        date: new Date(),
        msgRev: 0,
      },
    ]

    const result = await TranslationModel.insertTranslations(inputTranslations)

    expect(result.persistedTranslations.map((translation) => translation.messageId)).toEqual([1])
    expect(result.skippedTranslations.map((translation) => translation.messageId)).toEqual([2])

    const storedTranslations = await db
      .select()
      .from(schema.translations)
      .where(eq(schema.translations.chatId, chat.id))

    expect(storedTranslations).toHaveLength(1)
    expect(storedTranslations[0]?.messageId).toBe(1)

    const decryptedTranslation = decrypt({
      encrypted: storedTranslations[0]!.translation!,
      iv: storedTranslations[0]!.translationIv!,
      authTag: storedTranslations[0]!.translationTag!,
    })

    expect(decryptedTranslation).toBe("hola")
  })

  test("stores empty translation entities as null", async () => {
    const user = await testUtils.createUser("empty-translation-entities@test.com")
    const chat = await testUtils.createTestChat()

    await testUtils.createTestMessage({
      messageId: 1,
      chatId: chat.id,
      fromId: user.id,
      text: "hello",
    })

    const result = await TranslationModel.insertTranslations([
      {
        chatId: chat.id,
        messageId: 1,
        translation: "hola",
        entities: { entities: [] },
        language: "es",
        date: new Date(),
        msgRev: 0,
      },
    ])

    expect(result.persistedTranslations).toHaveLength(1)
    expect(result.skippedTranslations).toHaveLength(0)

    const storedTranslation = await db._query.translations.findFirst({
      where: and(
        eq(schema.translations.chatId, chat.id),
        eq(schema.translations.messageId, 1),
        eq(schema.translations.language, "es"),
      ),
    })

    expect(storedTranslation?.entities).toBeNull()
  })

  test("a late translation of an older revision is refused and not reported as saved", async () => {
    const user = await testUtils.createUser("stale-translation@test.com")
    const chat = await testUtils.createTestChat()
    await testUtils.createTestMessage({ messageId: 1, chatId: chat.id, fromId: user.id, text: "edited" })
    const translation = (msgRev: number, text: string): InputTranslation => ({
      chatId: chat.id, messageId: 1, translation: text, entities: null, language: "es", date: new Date(), msgRev,
    })

    // The edit's translation (rev 1) lands first; the original's (rev 0) job finishes later.
    const newer = await TranslationModel.insertTranslations([translation(1, "editado")])
    expect(newer.persistedTranslations).toHaveLength(1)
    const late = await TranslationModel.insertTranslations([translation(0, "original")])

    expect(late.persistedTranslations).toHaveLength(0)
    expect(late.staleTranslations.map((t) => t.msgRev)).toEqual([0])
    expect(late.skippedTranslations).toHaveLength(0)
    const [stored] = await db.select().from(schema.translations).where(eq(schema.translations.chatId, chat.id))
    expect(stored!.msgRev).toBe(1)
    expect(decrypt({ encrypted: stored!.translation!, iv: stored!.translationIv!, authTag: stored!.translationTag! }))
      .toBe("editado")

    // The same revision again still writes (a retry of the current job).
    const retry = await TranslationModel.insertTranslations([translation(1, "editado otra vez")])
    expect(retry.persistedTranslations).toHaveLength(1)
  })
})
