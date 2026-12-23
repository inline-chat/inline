import { beforeEach, describe, expect, it } from "bun:test"
import type { DbMessage, DbUser } from "@in/server/db/schema"
import type { DbFullMessage } from "@in/server/db/models/messages"
import type { DbFullPhoto, DbFullVoice } from "@in/server/db/models/files"
import { encodeFullMessage, encodeMessage } from "@in/server/realtime/encoders/encodeMessage"
import {
  BlockContent,
  BlockDisclosure_ActivityKind,
  BlockDisclosure_Kind,
  MessageEntities,
  MessageEntity_Type,
  MessageSendMode,
  Photo_Format,
  type Peer,
} from "@inline-chat/protocol/core"
import { encryptBinary } from "@in/server/modules/encryption/encryption"
import { MessageModel, type DbInputFullMessage } from "@in/server/db/models/messages"
import { encryptMessage } from "@in/server/modules/encryption/encryptMessage"
import { encryptStoredBlockContent } from "@in/server/modules/message/blockContentPayload"
import { displayMessageText } from "@in/server/modules/message/displayText"

const peer: Peer = {
  type: {
    oneofKind: "user",
    user: { userId: 100n },
  },
}

beforeEach(() => {
  // Needed for encryptBinary() when building encrypted entities for encodeMessage tests.
  process.env["ENCRYPTION_KEY"] = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
})

const baseMessage: DbMessage = {
  globalId: 1n,
  messageId: 1,
  randomId: null,
  text: null,
  textEncrypted: null,
  textIv: null,
  textTag: null,
  entitiesEncrypted: null,
  entitiesIv: null,
  entitiesTag: null,
  actionsEncrypted: null,
  actionsIv: null,
  actionsTag: null,
  systemMessageEncrypted: null,
  systemMessageIv: null,
  systemMessageTag: null,
  chatId: 10,
  fromId: 100,
  editDate: null,
  rev: 0,
  date: new Date("2025-01-01T00:00:00Z"),
  replyToMsgId: null,
  replyQuoteEncrypted: null,
  replyQuoteIv: null,
  replyQuoteTag: null,
  fwdFromPeerUserId: null,
  fwdFromPeerChatId: null,
  fwdFromMessageId: null,
  fwdFromSenderId: null,
  groupedId: null,
  mediaType: null,
  photoId: null,
  videoId: null,
  documentId: null,
  voiceId: null,
  fileId: null,
  isSticker: false,
  stickerId: null,
  pinnedAt: null,
  hasLink: null,
  blockContentId: null,
  countsAsUnread: true,
  viaApp: null,
  viaBotUserId: null,
  viaName: null,
    remoteVideo: null,
}

const baseUser: DbUser = {
  id: 100,
  email: null,
  phoneNumber: null,
  emailVerified: null,
  phoneVerified: null,
  firstName: null,
  lastName: null,
  bio: null,
  username: null,
  deleted: null,
  online: false,
  lastOnline: null,
  focused: null,
  focusUpdatedAt: null,
  date: new Date("2025-01-01T00:00:00Z"),
  photoFileId: null,
  photoId: null,
  photoStripped: null,
  photoTransparent: null,
  pendingSetup: null,
  timeZone: null,
  nextThreadNumber: 1,
  bot: null,
  botCreatorId: null,
  updateSeq: null,
  lastUpdateDate: null,
}

const buildMessage = (overrides: Partial<DbMessage> = {}): DbMessage => ({
  ...baseMessage,
  ...overrides,
})

const baseFullMessage: DbFullMessage = {
  globalId: 1n,
  messageId: 1,
  randomId: null,
  text: null,
  chatId: 10,
  fromId: 100,
  editDate: null,
  rev: 0,
  date: new Date("2025-01-01T00:00:00Z"),
  replyToMsgId: null,
  replyQuoteEncrypted: null,
  replyQuoteIv: null,
  replyQuoteTag: null,
  fwdFromPeerUserId: null,
  fwdFromPeerChatId: null,
  fwdFromMessageId: null,
  fwdFromSenderId: null,
  groupedId: null,
  mediaType: null,
  photoId: null,
  videoId: null,
  documentId: null,
  voiceId: null,
  fileId: null,
  isSticker: false,
  stickerId: null,
  pinnedAt: null,
  hasLink: null,
  blockContentId: null,
  countsAsUnread: true,
  viaApp: null,
  viaBotUserId: null,
  viaName: null,
    remoteVideo: null,
  entities: null,
  actions: null,
  systemMessage: null,
  blockContent: null,
  from: baseUser,
  reactions: [],
  photo: null,
  video: null,
  document: null,
  voice: null,
  messageAttachments: [],
}

const buildFullMessage = (overrides: Partial<DbFullMessage> = {}): DbFullMessage => ({
  ...baseFullMessage,
  ...overrides,
})

const voice: DbFullVoice = {
  id: 9,
  fileId: 10,
  date: new Date("2025-01-01T00:00:00Z"),
  duration: 12,
  waveform: Buffer.from([1, 2, 3]),
  file: {
    id: 10,
    fileUniqueId: "INV_TEST",
    userId: 100,
    date: new Date("2025-01-01T00:00:00Z"),
    fileSize: 321,
    mimeType: "audio/ogg",
    cdn: 1,
    fileType: "voice",
    videoDuration: null,
    thumbSize: null,
    thumbFor: null,
    bytesEncrypted: null,
    bytesIv: null,
    bytesTag: null,
    nameEncrypted: null,
    nameIv: null,
    nameTag: null,
    width: null,
    height: null,
    path: null,
  },
}

const currentBlockPhoto: DbFullPhoto = {
  id: 42,
  format: "png",
  width: 640,
  height: 480,
  transparent: null,
  stripped: null,
  strippedIv: null,
  strippedTag: null,
  date: new Date("2025-02-01T00:00:00Z"),
  photoSizes: [{
    id: 43,
    fileId: 44,
    photoId: 42,
    size: "f",
    width: 640,
    height: 480,
    file: {
      ...voice.file,
      id: 44,
      fileUniqueId: "PHO_CURRENT_BLOCK",
      fileSize: 777,
      mimeType: "image/png",
      fileType: "photo",
      width: 640,
      height: 480,
    },
  }],
}

describe("encodeMessage nudge", () => {
  it("encodes nudge media when mediaType is nudge", () => {
    const result = encodeMessage({
      message: buildMessage({ text: "👋", mediaType: "nudge" }),
      encodingForUserId: 100,
      encodingForPeer: { peer },
    })

    expect(result.media?.media.oneofKind).toBe("nudge")
  })

  it("does not encode nudge media for emoji-only text", () => {
    const result = encodeMessage({
      message: buildMessage({ text: " 👋 " }),
      encodingForUserId: 100,
      encodingForPeer: { peer },
    })

    expect(result.media?.media.oneofKind).not.toBe("nudge")
  })
})

describe("encodeFullMessage nudge", () => {
  it("encodes nudge media when mediaType is nudge", () => {
    const result = encodeFullMessage({
      message: buildFullMessage({ text: "👋", mediaType: "nudge" }),
      encodingForUserId: 100,
      encodingForPeer: { peer },
    })

    expect(result.media?.media.oneofKind).toBe("nudge")
  })

  it("does not encode nudge media for emoji-only text", () => {
    const result = encodeFullMessage({
      message: buildFullMessage({ text: "👋" }),
      encodingForUserId: 100,
      encodingForPeer: { peer },
    })

    expect(result.media?.media.oneofKind).not.toBe("nudge")
  })
})

describe("encodeFullMessage block photos", () => {
  it("projects current ready photos through nested blocks and preserves missing snapshots", () => {
    const staleCurrent = {
      id: 42n,
      date: 1n,
      format: Photo_Format.JPEG,
      sizes: [{ type: "f", w: 1, h: 1, size: 1, cdnUrl: "https://expired.invalid/current" }],
    }
    const staleMissing = {
      id: 404n,
      date: 2n,
      format: Photo_Format.JPEG,
      sizes: [{ type: "f", w: 2, h: 2, size: 2, cdnUrl: "https://expired.invalid/missing" }],
    }
    const blockContent = {
      blocks: [{
        kind: {
          oneofKind: "disclosure" as const,
          disclosure: { status: 0,
            summary: { offset: 0n, length: 0n },
            kind: BlockDisclosure_Kind.DEFAULT,
            activityKind: BlockDisclosure_ActivityKind.UNSPECIFIED,
            children: [{
              kind: {
                oneofKind: "album" as const,
                album: {
                  images: [
                    { alt: { offset: 0n, length: 0n }, state: { oneofKind: "ready" as const, ready: staleCurrent } },
                    { alt: { offset: 0n, length: 0n }, state: { oneofKind: "ready" as const, ready: staleMissing } },
                  ],
                },
              },
            }],
          },
        },
      }],
    }

    const result = encodeFullMessage({
      message: buildFullMessage({
        text: "",
        blockContent,
        blockContentPhotos: new Map([[42n, currentBlockPhoto]]),
      }),
      encodingForUserId: 100,
      encodingForPeer: { peer },
    })

    const disclosure = result.blockContent?.blocks[0]
    expect(disclosure?.kind.oneofKind).toBe("disclosure")
    if (disclosure?.kind.oneofKind !== "disclosure") throw new Error("Expected disclosure")
    const album = disclosure.kind.disclosure.children[0]
    if (album?.kind.oneofKind !== "album") throw new Error("Expected album")
    const [projectedCurrent, projectedMissing] = album.kind.album.images
    expect(projectedCurrent?.state.oneofKind).toBe("ready")
    if (projectedCurrent?.state.oneofKind !== "ready") throw new Error("Expected ready photo")
    expect(projectedCurrent.state.ready.format).toBe(Photo_Format.PNG)
    expect(projectedCurrent.state.ready.sizes[0]?.size).toBe(777)
    expect(projectedMissing?.state.oneofKind).toBe("ready")
    if (projectedMissing?.state.oneofKind !== "ready") throw new Error("Expected ready fallback")
    expect(projectedMissing.state.ready.sizes[0]?.cdnUrl).toBe("https://expired.invalid/missing")

    expect(staleCurrent.sizes[0]?.cdnUrl).toBe("https://expired.invalid/current")
  })
})

describe("encode voice", () => {
  it("encodes voice media when voice is present", () => {
    const result = encodeMessage({
      message: buildMessage({ mediaType: "voice", voiceId: 9 }),
      voice,
      encodingForUserId: 100,
      encodingForPeer: { peer },
    })

    expect(result.media?.media.oneofKind).toBe("voice")
    if (result.media?.media.oneofKind !== "voice") {
      throw new Error("Expected voice media")
    }
    const encodedVoice = result.media.media.voice.voice
    expect(encodedVoice).toBeTruthy()
    expect(encodedVoice?.duration).toBe(12)
  })

  it("derives voice MIME from storage extension when an old row is missing MIME", () => {
    const result = encodeMessage({
      message: buildMessage({ mediaType: "voice", voiceId: 9 }),
      voice: {
        ...voice,
        file: {
          ...voice.file,
          mimeType: null,
          path: "voices/voice-9.m4a",
        },
      },
      encodingForUserId: 100,
      encodingForPeer: { peer },
    })

    expect(result.media?.media.oneofKind).toBe("voice")
    if (result.media?.media.oneofKind !== "voice") {
      throw new Error("Expected voice media")
    }
    expect(result.media.media.voice.voice?.mimeType).toBe("audio/mp4")
  })

  it("derives voice MIME from storage extension when an old row has unsupported MIME", () => {
    const result = encodeMessage({
      message: buildMessage({ mediaType: "voice", voiceId: 9 }),
      voice: {
        ...voice,
        file: {
          ...voice.file,
          mimeType: "application/octet-stream",
          path: "voices/voice-9.m4a",
        },
      },
      encodingForUserId: 100,
      encodingForPeer: { peer },
    })

    expect(result.media?.media.oneofKind).toBe("voice")
    if (result.media?.media.oneofKind !== "voice") {
      throw new Error("Expected voice media")
    }
    expect(result.media.media.voice.voice?.mimeType).toBe("audio/mp4")
  })

  it("does not encode mislabelled voice media", () => {
    const result = encodeMessage({
      message: buildMessage({ mediaType: "voice", voiceId: 9 }),
      voice: {
        ...voice,
        file: {
          ...voice.file,
          mimeType: "audio/ogg",
          path: "voices/voice-9.m4a",
        },
      },
      encodingForUserId: 100,
      encodingForPeer: { peer },
    })

    expect(result.media).toBeUndefined()
  })

  it("encodes full voice media when full message has a voice relation", () => {
    const result = encodeFullMessage({
      message: buildFullMessage({ mediaType: "voice", voiceId: 9, voice }),
      encodingForUserId: 100,
      encodingForPeer: { peer },
    })

    expect(result.media?.media.oneofKind).toBe("voice")
    if (result.media?.media.oneofKind !== "voice") {
      throw new Error("Expected voice media")
    }
    const encodedVoice = result.media.media.voice.voice
    expect(encodedVoice).toBeTruthy()
    expect(encodedVoice?.waveform).toEqual(new Uint8Array([1, 2, 3]))
  })
})

describe("mentioned", () => {
  const mentionedEntities: MessageEntities = {
    entities: [
      {
        type: MessageEntity_Type.MENTION,
        offset: 0n,
        length: 3n,
        entity: { oneofKind: "mention", mention: { userId: 123n } },
      },
    ],
  }

  it("sets mentioned=true when entities mention the encoding user (encodeFullMessage)", () => {
    const result = encodeFullMessage({
      message: buildFullMessage({ entities: mentionedEntities }),
      encodingForUserId: 123,
      encodingForPeer: { peer },
    })

    expect(result.mentioned).toBe(true)
  })

  it("sets mentioned=false when entities do not mention the encoding user (encodeFullMessage)", () => {
    const result = encodeFullMessage({
      message: buildFullMessage({ entities: mentionedEntities }),
      encodingForUserId: 999,
      encodingForPeer: { peer },
    })

    expect(result.mentioned).toBe(false)
  })

  it("sets mentioned=true when entities mention the encoding user (encodeMessage, encrypted entities)", () => {
    const encryptedEntities = encryptBinary(MessageEntities.toBinary(mentionedEntities))

    const result = encodeMessage({
      message: buildMessage({
        entitiesEncrypted: encryptedEntities.encrypted,
        entitiesIv: encryptedEntities.iv,
        entitiesTag: encryptedEntities.authTag,
      }),
      encodingForUserId: 123,
      encodingForPeer: { peer },
    })

    expect(result.mentioned).toBe(true)
  })

  it("sets mentioned=false when there are no entities (encodeMessage)", () => {
    const result = encodeMessage({
      message: buildMessage(),
      encodingForUserId: 123,
      encodingForPeer: { peer },
    })

    expect(result.mentioned).toBe(false)
  })
})

describe("service messages", () => {
  it("keeps generated transcription quiet in direct and history projections", () => {
    const service = {
      event: {
        oneofKind: "gridTranscript" as const,
        gridTranscript: { runId: "run", segmentId: "segment", speakerUserId: 200n, kind: 0 },
      },
    }
    const direct = encodeMessage({
      message: { ...buildMessage({ text: "Transcript · Ben: Hello", countsAsUnread: false }), systemMessage: service },
      encodingForUserId: 100,
      encodingForPeer: { peer },
    })
    const history = encodeFullMessage({
      message: buildFullMessage({ text: "Transcript · Ben: Hello", countsAsUnread: false, systemMessage: service }),
      encodingForUserId: 100,
      encodingForPeer: { peer },
    })
    for (const result of [direct, history]) {
      expect(result.countsAsUnread).toBe(false)
      expect(result.sendMode).toBe(MessageSendMode.MODE_SILENT)
      expect(result.mentioned).toBe(false)
      expect(result.serviceMessage?.event).toEqual(service.event)
    }
  })

  it("encodes thread backlink service metadata on full messages", () => {
    const result = encodeFullMessage({
      message: buildFullMessage({
        text: "Linked from Source",
        systemMessage: {
          event: {
            oneofKind: "threadBacklink",
            threadBacklink: { graphLinkId: 42n, sourceChatId: 10n, sourceTitle: "Source" },
          },
        },
      }),
      encodingForUserId: 100,
      encodingForPeer: { peer },
    })

    expect(result.message).toBe("Linked from Source")
    expect(result.serviceMessage?.event.oneofKind).toBe("threadBacklink")
    if (result.serviceMessage?.event.oneofKind !== "threadBacklink") {
      throw new Error("expected thread backlink service message")
    }
    expect(result.serviceMessage.event.threadBacklink.sourceChatId).toBe(10n)
    expect(result.serviceMessage.event.threadBacklink.sourceTitle).toBe("Source")
  })

  it("encodes pinned message service metadata with target message id", () => {
    const result = encodeFullMessage({
      message: buildFullMessage({
        text: "Pinned a message",
        systemMessage: {
          event: {
            oneofKind: "pinnedMessage",
            pinnedMessage: {
              pinnedMessageGlobalId: 900n,
              pinnedMessageId: 12n,
            },
          },
        },
      }),
      encodingForUserId: 100,
      encodingForPeer: { peer },
    })

    expect(result.message).toBe("Pinned a message")
    expect(result.serviceMessage?.event.oneofKind).toBe("pinnedMessage")
    if (result.serviceMessage?.event.oneofKind !== "pinnedMessage") {
      throw new Error("Expected pinned message service metadata")
    }
    expect(result.serviceMessage.event.pinnedMessage.messageId).toBe(12n)
  })

  it("encodes service metadata on non-full processed messages when present", () => {
    const result = encodeMessage({
      message: {
        ...buildMessage({ text: "Pinned a message" }),
        systemMessage: {
          event: {
            oneofKind: "pinnedMessage",
            pinnedMessage: {
              pinnedMessageGlobalId: 901n,
              pinnedMessageId: 13n,
            },
          },
        },
      },
      encodingForUserId: 100,
      encodingForPeer: { peer },
    })

    expect(result.serviceMessage?.event.oneofKind).toBe("pinnedMessage")
    if (result.serviceMessage?.event.oneofKind !== "pinnedMessage") {
      throw new Error("Expected pinned message service metadata")
    }
    expect(result.serviceMessage.event.pinnedMessage.messageId).toBe(13n)
  })
})

describe("NUL in message text", () => {
  // "before" + NUL? + "🚀 " + bold "after"; the code block covers everything after the summary.
  const storedProgressRow = (text: string, mirrorText = text) => {
    const boldStart = text.indexOf("after")
    const entities = MessageEntities.create({
      entities: [{ type: MessageEntity_Type.BOLD, offset: BigInt(boldStart), length: 5n, entity: { oneofKind: undefined } }],
    })
    const blockContent = BlockContent.create({
      blocks: [
        {
          kind: {
            oneofKind: "disclosure",
            disclosure: {
              summary: { offset: 0n, length: 6n },
              children: [
                { kind: { oneofKind: "code", code: { text: { offset: 6n, length: BigInt(text.length - 6) } } } },
              ],
              kind: BlockDisclosure_Kind.PROGRESS,
              activityKind: BlockDisclosure_ActivityKind.UNSPECIFIED,
              status: 0,
            },
          },
        },
      ],
    })
    const payload = encryptStoredBlockContent({ text: mirrorText, entities, blockContent })
    const encrypted = encryptMessage(text)
    const encryptedEntities = encryptBinary(MessageEntities.toBinary(entities))
    const row: DbInputFullMessage = {
      ...buildMessage({
        textEncrypted: encrypted.encrypted,
        textIv: encrypted.iv,
        textTag: encrypted.authTag,
        entitiesEncrypted: encryptedEntities.encrypted,
        entitiesIv: encryptedEntities.iv,
        entitiesTag: encryptedEntities.authTag,
        blockContentId: 1n,
      }),
      blockContent: {
        id: 1n,
        payloadEncrypted: payload.encrypted,
        payloadIv: payload.iv,
        payloadTag: payload.authTag,
        schemaVersion: 1,
        revision: 0,
        createdAt: new Date("2026-10-31T00:00:00Z"),
        updatedAt: new Date("2026-10-31T00:00:00Z"),
      },
      from: baseUser,
      reactions: [],
      photo: null,
      video: null,
      document: null,
      voice: null,
      messageAttachments: [],
    }
    return { row, blockContent, entities }
  }

  for (const text of ["before🚀 after", "before\0🚀 after\0"]) {
    it(`keeps blocks and ranges on live and fetched messages (${text.includes("\0") ? "NUL" : "control"})`, () => {
      const { row, blockContent, entities } = storedProgressRow(text)
      const shown = text.replaceAll("\0", "�")

      const live = encodeMessage({ message: { ...row, blockContent }, encodingForUserId: 100, encodingForPeer: { peer } })
      expect(live.message).toBe(shown)
      expect(live.message?.length).toBe(text.length)
      expect(live.blockContent).toEqual(blockContent)

      // Storage stays exact, so the block-content mirror still matches.
      const processed = MessageModel.processMessage(row)
      expect(processed.text).toBe(text)
      expect(processed.blockContent).toEqual(blockContent)

      const fetched = encodeFullMessage({ message: processed, encodingForUserId: 100, encodingForPeer: { peer } })
      expect(fetched.message).toBe(shown)
      expect(fetched.blockContent).toEqual(blockContent)
      expect(fetched.entities).toEqual(entities)
      const bold = fetched.entities!.entities[0]!
      expect(fetched.message!.slice(Number(bold.offset), Number(bold.offset + bold.length))).toBe("after")
    })
  }

  it("still drops blocks whose stored mirror does not match the text", () => {
    const { row } = storedProgressRow("before\0🚀 after", "before🚀 after!")
    const processed = MessageModel.processMessage(row)
    expect(processed.blockContent).toBeNull()
    expect(encodeFullMessage({ message: processed, encodingForUserId: 100, encodingForPeer: { peer } }).blockContent).toBeUndefined()
  })

  it("keeps blocks and drops entities an older edit left on the message", () => {
    const { row, blockContent } = storedProgressRow("before🚀 after")
    const payload = encryptStoredBlockContent({ text: "before🚀 after", blockContent })
    const processed = MessageModel.processMessage({
      ...row,
      blockContent: {
        ...row.blockContent!,
        payloadEncrypted: payload.encrypted,
        payloadIv: payload.iv,
        payloadTag: payload.authTag,
      },
    })
    expect(processed.blockContent).toEqual(blockContent)
    expect(processed.entities).toBeNull()
  })

  it("uses the block copy's entities when the message has different ones", () => {
    const { row, entities } = storedProgressRow("before🚀 after")
    const older = encryptBinary(MessageEntities.toBinary(MessageEntities.create({
      entities: [{ type: MessageEntity_Type.ITALIC, offset: 0n, length: 6n, entity: { oneofKind: undefined } }],
    })))
    const processed = MessageModel.processMessage({
      ...row, entitiesEncrypted: older.encrypted, entitiesIv: older.iv, entitiesTag: older.authTag,
    })
    expect(processed.blockContent).not.toBeNull()
    expect(processed.entities).toEqual(entities)
  })

  it("replaces NUL only for display", () => {
    expect(displayMessageText("a\0b\0")).toBe("a�b�")
    expect(displayMessageText("plain")).toBe("plain")
    expect(displayMessageText(null)).toBeNull()
    expect(displayMessageText(undefined)).toBeUndefined()
  })
})

describe("encodeMessage via", () => {
  it("carries the agent that sent the message", () => {
    const result = encodeMessage({
      message: buildMessage({ text: "Deploy checklist", viaApp: "claude-code" }),
      encodingForUserId: 100,
      encodingForPeer: { peer },
    })

    expect(result.via).toEqual({ source: { oneofKind: "app", app: "claude-code" }, name: "Claude Code" })
  })

  it("leaves plain messages without via", () => {
    const result = encodeFullMessage({
      message: buildFullMessage({ text: "hi" }),
      encodingForUserId: 100,
      encodingForPeer: { peer },
    })

    expect(result.via).toBeUndefined()
  })

  it("carries a bot signer from full messages", () => {
    const result = encodeFullMessage({
      message: buildFullMessage({ text: "metrics", viaBotUserId: 77, viaName: "Atlas" }),
      encodingForUserId: 100,
      encodingForPeer: { peer },
    })

    expect(result.via).toEqual({ source: { oneofKind: "botUserId", botUserId: 77n }, name: "Atlas" })
  })
})
