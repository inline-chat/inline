/**
 * Voice messages from the composer (the Mac's record button): the
 * microphone button stands where Send is while the composer is empty; a
 * click starts recording (`VoiceRecorder` in `@inline/platform`), the bar
 * shows the time, Cancel drops it and Send sends it at once as a voice
 * message: `attachFile` as a voice note with its length and waveform, then
 * one `sendMedia` with its optimistic row, as attachments go. The reply the
 * composer holds goes with it, and "Send as Silent" applies.
 *
 * Framework-free; the composer view draws it (`ComposerView.tsx`).
 */

import { newClientKey, type AttachmentId, type AttachmentInfo, type IntentResult, type MessageRow } from "@inline/core-protocol"
import { mediaSendIntents, newAttachmentId, optimisticMediaRow } from "@inline/core-protocol/media-sends"
import type { ChatID, MessageID, UserID } from "@inline/ids"
import { MAX_VOICE_MS, pageVoiceEnv, voiceMimeType, VoiceRecorder, type VoiceRecorderEnv, type VoiceRecording } from "@inline/platform"
import { signal, type ReadSignal, type StoreClient } from "@inline/reactive"

/** Where the optimistic row goes (`appendTo` the chat window), as for other sends. */
type PlaceRow = (row: MessageRow) => { row: MessageRow; appendTo?: number[] }

/** Whether it went into the chat; when not, why, in words, where that is known. */
export type VoiceSent = { readonly sent: boolean; readonly why?: string }

export type VoiceMessageOptions = {
  readonly client: Pick<StoreClient, "intent" | "store">
  /** The chat it goes to; or, where the chat is made by its first message, what makes it and has `send` put the message in it. */
  readonly chatId: ChatID | ((send: (chatId: ChatID, placeRow: PlaceRow) => Promise<boolean>) => Promise<VoiceSent>)
  /** Why a message could not be sent as things are: said before it is recorded, as a recording that is refused is lost. */
  readonly refusal?: () => string | undefined
  readonly userId: UserID
  /** Default: the page's (`pageVoiceEnv`). */
  readonly env?: VoiceRecorderEnv
  /** The reply the composer holds, taken when the voice note is sent (and then cleared). */
  readonly takeReply?: () => MessageID | undefined
  /** "Send as Silent" is on. */
  readonly silent?: () => boolean
  readonly placeRow?: PlaceRow
  /** The microphone is about to listen: what plays should stop. */
  readonly onStart?: () => void
  /** Seconds since the epoch. */
  readonly now?: () => number
}

const accepted = (result: IntentResult | undefined) => result?.status === "accepted" || result?.status === "confirmed"

export class VoiceMessage {
  readonly recorder: VoiceRecorder
  readonly #options: VoiceMessageOptions
  readonly #error = signal<string | null>(null)
  /** Why the last recording or send failed, in words; null when there is nothing to say. */
  readonly error: ReadSignal<string | null> = this.#error

  constructor(options: VoiceMessageOptions) {
    this.#options = options
    const env = options.env ?? pageVoiceEnv()
    if (!env) throw new Error("Voice recording is not available")
    this.recorder = new VoiceRecorder(env)
  }

  get supported(): boolean {
    return this.recorder.supported
  }

  /** Start recording (from a click). Says so when the microphone is refused. */
  #cancelled = false

  async start(): Promise<void> {
    this.#error.set(null)
    this.#cancelled = false
    const refusal = this.#options.refusal?.()
    if (refusal !== undefined) return this.#error.set(refusal)
    this.#options.onStart?.()
    try {
      await this.recorder.start(
        () => void this.send(),
        () => this.#error.set("The microphone was disconnected."),
      )
    } catch (error) {
      if (this.#cancelled) return
      const name = (error as { name?: string } | undefined)?.name
      this.#error.set(
        name === "NotAllowedError" || name === "SecurityError"
          ? "Inline can't use the microphone. Allow it in the browser's site settings."
          : name === "NotFoundError"
            ? "No microphone was found."
            : "Couldn't start recording.",
      )
    }
  }

  cancel(): void {
    this.#cancelled = true
    this.#error.set(null)
    this.recorder.cancel()
  }

  clearError(): void {
    this.#error.set(null)
  }

  /** Stop and send. Resolves once the core has the send (or it was refused). */
  async send(): Promise<boolean> {
    const recording = await this.recorder.stop()
    if (!recording) return false
    return this.#send(recording)
  }

  async #send(recording: VoiceRecording): Promise<boolean> {
    const { client, chatId: into, placeRow = (row) => ({ row }) } = this.#options
    const attachmentId = newAttachmentId()
    const duration = Math.max(1, Math.round(Math.min(recording.durationMs, MAX_VOICE_MS) / 1000))
    const staged = await Promise.resolve(
      client.intent({
        kind: "attachFile",
        attachmentId,
        file: recording.blob,
        fileName: recording.fileName,
        mimeType: recording.mimeType,
        as: "voice",
        duration,
        ...(recording.waveform.length > 0 ? { waveform: recording.waveform } : {}),
      }),
    ).catch(() => undefined)
    if (!accepted(staged)) {
      this.#error.set("Couldn't send the voice message.")
      return false
    }
    const { sent, why }: VoiceSent = await (typeof into === "function"
      ? into((chatId, place) => this.#sendTo(chatId, place, attachmentId, recording, duration))
      : this.#sendTo(into, placeRow, attachmentId, recording, duration).then((sent) => ({ sent })))
    this.#error.set(sent ? null : (why ?? "Couldn't send the voice message."))
    return sent
  }

  async #sendTo(chatId: ChatID, placeRow: PlaceRow, attachmentId: AttachmentId, recording: VoiceRecording, duration: number): Promise<boolean> {
    const { client } = this.#options
    const date = Math.floor(this.#options.now?.() ?? Date.now() / 1000)
    const replyTo = this.#options.takeReply?.()
    const [intent] = mediaSendIntents({
      chatId,
      date,
      ...(replyTo ? { replyToMessageId: replyTo } : {}),
      ...(this.#options.silent?.() ? { silent: true } : {}),
      attachments: [{ attachmentId, clientKey: newClientKey() }],
    })
    if (!intent) return false
    const info: AttachmentInfo = {
      kind: "voice",
      fileName: recording.fileName,
      mimeType: recording.mimeType,
      size: recording.blob.size,
      duration,
      ...(recording.waveform.length > 0 ? { waveform: recording.waveform } : {}),
    }
    const handle = client.intent(intent)
    const row = optimisticMediaRow(intent, info, this.#options.userId, date, handle.tx)
    client.store.addOverlay(handle.tx, [placeRow(row)])
    return accepted(await Promise.resolve(handle).catch(() => undefined))
  }

  dispose(): void {
    this.recorder.cancel()
  }
}

/** Voice messages where the browser can record a type the server takes. */
export const newVoiceMessage = (options: Omit<VoiceMessageOptions, "env">): VoiceMessage | undefined => {
  const env = pageVoiceEnv()
  return env && voiceMimeType(env.isTypeSupported) ? new VoiceMessage({ ...options, env }) : undefined
}
