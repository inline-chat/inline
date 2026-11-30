import { describe, expect, test } from "bun:test"
import { MessageEntity_Type, type MessageEntities } from "@inline-chat/protocol/core"
import { encodeTranslation, encodeUnencryptedTranslation } from "./encodeTranslation"
import { encrypt } from "@in/server/modules/encryption/encryption"

describe("encodeTranslation", () => {
  test("encodes missing persisted translation entities as an explicit empty entity list", () => {
    const translation = encodeTranslation({
      translation: {
        messageId: 42,
        language: "en",
        translation: null,
        translationIv: null,
        translationTag: null,
        date: new Date(0),
        msgRev: 0,
        entities: null,
      } as any,
    })

    expect(translation.entities).toEqual({ entities: [] })
  })

  test("encodes missing unencrypted translation entities as an explicit empty entity list", () => {
    const translation = encodeUnencryptedTranslation({
      translation: {
        chatId: 1,
        messageId: 42,
        language: "en",
        translation: "hello",
        date: new Date(0),
        msgRev: 0,
        entities: null,
      },
    })

    expect(translation.entities).toEqual({ entities: [] })
  })

  test("preserves provided unencrypted translation entities", () => {
    const entities: MessageEntities = {
      entities: [
        {
          type: MessageEntity_Type.BOLD,
          offset: 0n,
          length: 5n,
          entity: { oneofKind: undefined },
        },
      ],
    }

    const translation = encodeUnencryptedTranslation({
      translation: {
        chatId: 1,
        messageId: 42,
        language: "en",
        translation: "hello",
        date: new Date(0),
        msgRev: 0,
        entities,
      },
    })

    expect(translation.entities).toEqual(entities)
  })
  test("shows NUL in translations as U+FFFD and keeps entity ranges", () => {
    process.env["ENCRYPTION_KEY"] ??= "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
    const entities: MessageEntities = {
      entities: [{ type: MessageEntity_Type.BOLD, offset: 3n, length: 5n, entity: { oneofKind: undefined } }],
    }
    const unencrypted = encodeUnencryptedTranslation({
      translation: {
        chatId: 1,
        messageId: 42,
        language: "en",
        translation: "hi\0 there\0",
        date: new Date(0),
        msgRev: 0,
        entities,
      },
    })
    expect(unencrypted.translation).toBe("hi\uFFFD there\uFFFD")
    expect(unencrypted.translation.length).toBe("hi\0 there\0".length)
    expect(unencrypted.entities).toEqual(entities)

    const encrypted = encrypt("hi\0 there\0")
    const persisted = encodeTranslation({
      translation: {
        messageId: 42,
        language: "en",
        translation: encrypted.encrypted,
        translationIv: encrypted.iv,
        translationTag: encrypted.authTag,
        date: new Date(0),
        msgRev: 0,
        entities: null,
      } as any,
    })
    expect(persisted.translation).toBe("hi\uFFFD there\uFFFD")
  })
})
