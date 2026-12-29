import type { InputPeer } from "@inline-chat/protocol/core"
import type { DbFullVoice } from "@in/server/db/models/files"
import { MessageModel, MessageRevisionConflict } from "@in/server/db/models/messages"
import { ModelError } from "@in/server/db/models/_errors"
import type { DbMessage } from "@in/server/db/schema"
import type { FunctionContext } from "@in/server/functions/_types"
import { editMessage } from "@in/server/functions/messages.editMessage"
import { applicationBackgroundWork } from "@in/server/lifecycle/backgroundWork"
import { defaultPrivacySettings } from "@in/server/db/models/userSettings/types"
import { getCachedUserSettings } from "@in/server/modules/cache/userSettings"
import { Log } from "@in/server/utils/log"
import { transcribeVoiceWithOpenAI, type VoiceTranscriber } from "./openAITranscriber"
import {
  baseVoiceTranscriptionContext,
  buildVoiceTranscriptionContext,
  type VoiceTranscriptionContext,
} from "./prompt"

const log = new Log("modules/voiceTranscription")

export type VoiceMessageTranscriptionInput = {
  message: DbMessage
  voice: DbFullVoice
  /** Who speaks, when that is not the sender: a forward comes from whoever passed it on. */
  speakerId?: number
  inputPeer: InputPeer
  context: FunctionContext
}

export type VoiceMessageTranscriptionDeps = {
  transcribeVoice: VoiceTranscriber
  editText: typeof editMessage
  buildContext?: typeof buildVoiceTranscriptionContext
  senderAllowsTranscription?: (userId: number) => Promise<boolean>
}

/** The speaker's privacy setting decides, since it is their audio. */
const senderAllowsVoiceTranscription = async (userId: number): Promise<boolean> => {
  const settings = await getCachedUserSettings(userId)
  return settings?.privacy.transcribeVoiceMessages ?? defaultPrivacySettings.transcribeVoiceMessages
}

type VoiceTranscriptionRun = (input: VoiceMessageTranscriptionInput) => Promise<{ didEdit: boolean; text?: string }>

export const scheduleVoiceTranscription = (
  input: VoiceMessageTranscriptionInput,
  run: VoiceTranscriptionRun = transcribeAndEditVoiceMessage,
): void => {
  const work = run(input).catch((error) => {
    log.error("Voice transcription failed", error, {
      chatId: input.message.chatId,
      messageId: input.message.messageId,
      voiceId: input.voice.id,
      fileId: input.voice.fileId,
    })
  })
  // Register synchronously: the next test cleanup or process shutdown must
  // not race the worker's first database read.
  applicationBackgroundWork.track(work)
}

export const VoiceTranscriptionModule = {
  schedule(input: VoiceMessageTranscriptionInput) {
    scheduleVoiceTranscription(input)
  },

  transcribeAndEditVoiceMessage,
}

export async function transcribeAndEditVoiceMessage(
  input: VoiceMessageTranscriptionInput,
  deps: VoiceMessageTranscriptionDeps = {
    transcribeVoice: transcribeVoiceWithOpenAI,
    editText: editMessage,
  },
): Promise<{ didEdit: boolean; text?: string }> {
  if (!shouldStartTranscription(input.message, input.voice)) {
    return { didEdit: false }
  }

  const senderAllows = deps.senderAllowsTranscription ?? senderAllowsVoiceTranscription
  if (!(await senderAllows(input.speakerId ?? input.message.fromId))) {
    log.info("Skipping voice transcription: speaker turned it off", {
      chatId: input.message.chatId,
      messageId: input.message.messageId,
      voiceId: input.voice.id,
    })
    return { didEdit: false }
  }

  const latestBeforeTranscription = await currentVoiceMessage(input)
  if (!shouldApplyTranscript(latestBeforeTranscription, input.message, input.voice)) {
    return { didEdit: false }
  }

  const transcriptionContext = await safeBuildContext(input, deps.buildContext)
  log.info("Starting voice transcription", {
    chatId: input.message.chatId,
    messageId: input.message.messageId,
    voiceId: input.voice.id,
    fileId: input.voice.fileId,
    chatType: transcriptionContext.chatType,
    promptLength: transcriptionContext.prompt.length,
    keywordCount: transcriptionContext.keywords.length,
    languageHintCount: transcriptionContext.languages.length,
    recentTranscriptCount: transcriptionContext.recentTranscriptCount,
    participantCount: transcriptionContext.participantCount,
    includedParticipantCount: transcriptionContext.includedParticipantCount,
    hasChatTitle: transcriptionContext.hasChatTitle,
    hasSpaceName: transcriptionContext.hasSpaceName,
  })

  const text = await deps.transcribeVoice(input.voice, {
    prompt: transcriptionContext.prompt,
    keywords: transcriptionContext.keywords,
    languages: transcriptionContext.languages,
  })
  if (!text) {
    log.warn("Voice transcription produced no text", {
      chatId: input.message.chatId,
      messageId: input.message.messageId,
      voiceId: input.voice.id,
      fileId: input.voice.fileId,
    })
    return { didEdit: false }
  }

  const latestMessage = await currentVoiceMessage(input)
  if (!shouldApplyTranscript(latestMessage, input.message, input.voice)) {
    log.info("Skipping voice transcription edit: message changed before transcription completed", {
      chatId: input.message.chatId,
      messageId: input.message.messageId,
      voiceId: input.voice.id,
      fileId: input.voice.fileId,
    })
    return { didEdit: false, text }
  }

  try {
    await deps.editText(
      {
        messageId: BigInt(input.message.messageId),
        peer: input.inputPeer,
        text,
        parseMarkdown: false,
        expectedRevision: input.message.rev ?? 0,
        expectedVoiceId: input.voice.id,
      },
      input.context,
    )
  } catch (error) {
    if (error instanceof MessageRevisionConflict) return { didEdit: false, text }
    throw error
  }

  log.info("Applied voice transcription edit", {
    chatId: input.message.chatId,
    messageId: input.message.messageId,
    voiceId: input.voice.id,
    fileId: input.voice.fileId,
    transcriptLength: text.length,
  })

  return { didEdit: true, text }
}

async function safeBuildContext(
  input: VoiceMessageTranscriptionInput,
  buildContext: typeof buildVoiceTranscriptionContext = buildVoiceTranscriptionContext,
): Promise<VoiceTranscriptionContext> {
  try {
    return await buildContext(input)
  } catch (error) {
    log.warn("Failed to build voice transcription prompt context", {
      error,
      chatId: input.message.chatId,
      messageId: input.message.messageId,
      voiceId: input.voice.id,
      fileId: input.voice.fileId,
    })
    return baseVoiceTranscriptionContext()
  }
}

function shouldStartTranscription(message: DbMessage, voice: DbFullVoice): boolean {
  if (message.mediaType !== "voice" || message.voiceId !== voice.id) {
    return false
  }

  return isBlank(message.text)
}

function shouldApplyTranscript(
  latestMessage: Awaited<ReturnType<typeof MessageModel.getMessage>> | undefined,
  originalMessage: DbMessage,
  voice: DbFullVoice,
): boolean {
  if (!latestMessage) return false
  if (latestMessage.mediaType !== "voice" || latestMessage.voiceId !== voice.id) {
    return false
  }

  if ((latestMessage.rev ?? 0) !== (originalMessage.rev ?? 0)) {
    return false
  }

  return isBlank(latestMessage.text)
}

async function currentVoiceMessage(
  input: VoiceMessageTranscriptionInput,
): Promise<Awaited<ReturnType<typeof MessageModel.getMessage>> | undefined> {
  try {
    return await MessageModel.getMessage(input.message.messageId, input.message.chatId)
  } catch (error) {
    if (error instanceof ModelError && error.code === ModelError.Codes.MESSAGE_INVALID) return undefined
    throw error
  }
}

function isBlank(text: string | null | undefined): boolean {
  return !text || text.trim().length === 0
}
