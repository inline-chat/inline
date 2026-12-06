/**
 * The composer for one open chat: `createComposerModel` fed from the chat
 * (send, draft save, the draft restored synchronously when the chat is
 * resident, and a draft that arrives later), registered with the shell for
 * focus and with the unsaved-work tracker for the service worker's reload
 * check and the `pagehide` flush. Framework-free; the pane view creates it
 * with `createModel` per chat, and disposing it flushes the pending draft.
 *
 * Also, when given: `@` suggestions (`suggest`, from `ChatMentions`), the
 * rule-14 check after a send with mentions (`onAccepted`), this user's
 * typing (`reporter`: typing on edits, a stop on send and when the composer
 * empties; owned and disposed here; with attachments also "sending photo"
 * while a sent file uploads), and attachments (`attachments`: paste,
 * drop and the Attach button, sent as media; the model loads on the first
 * file, `chat-attachments.ts`).
 */

import { rowKey, type MessageRow, type UserRow } from "@inline/core-protocol"
import { userShortName } from "@inline/chat-ui"
import type { MessageID } from "@inline/ids"
import { effect, signal, type Dispose, type ReadSignal } from "@inline/reactive"
import type { VoiceMessage, VoiceMessageOptions } from "./voice-message"
import type { VoiceControl } from "../composer/model"
import type { PaneId } from "@inline/view"
import { receivedMessageKey, type ComposerSendRequest } from "@inline/view/features"
import type { SuggestFn } from "../composer/autocomplete"
import { createComposerModel, type ComposerModel, type ComposerModelOptions, type MessagePreview } from "../composer/model"
import type { ComposeReporter } from "../typing/outgoing"
import { attachmentOptions, type LazyAttachments, type SessionAttachments } from "./chat-attachments"
import type { SendKey } from "../settings/preferences"
import { followDraft, type OpenChat } from "./chat-pane-model"

export type ChatComposerDeps = {
  readonly chat: OpenChat
  readonly paneId: PaneId
  readonly safeUrl: (url: string) => string | null
  /** The shell's focus registry (`ShellModel` fits). */
  readonly shell: {
    registerComposer(paneId: PaneId, composer: Pick<ComposerModel, "focus" | "focused">): () => void
  }
  /** Unsaved work (`UnsavedWork` fits). */
  readonly unsaved: { register(source: () => boolean): () => void; onFlush(flush: () => void): () => void }
  /** Escape in an empty composer: focus the message list. */
  readonly focusTimeline: () => void
  /** The send key preference (`preferences.sendKey`), followed live. Default Enter. */
  readonly sendKey?: ReadSignal<SendKey>
  /** Voice messages: the client and viewer to send them as (`VoiceMessage`). Absent: no microphone button. */
  readonly voice?: {
    readonly client: VoiceMessageOptions["client"]
    readonly userId: VoiceMessageOptions["userId"]
    readonly placeRow?: VoiceMessageOptions["placeRow"]
  }
  /** Reply and Edit from message actions reach this composer while its pane shows the chat (`MessageActions`). */
  readonly actions?: { registerComposer(chatId: OpenChat["chatId"], composer: ComposerModel, paneId?: PaneId): Dispose }
  /** The session's rows, for the reply and edit banners (`store.peekRow`). */
  readonly peekRow?: (key: ReturnType<typeof rowKey>) => unknown
  /** Rows for the active `@` trigger (`ChatMentions.suggest`). */
  readonly suggest?: SuggestFn
  /** A send (not an edit) was accepted: the rule-14 mention check (`ChatMentions.afterSend`). */
  readonly onAccepted?: (request: { readonly entities?: ComposerSendRequest["entities"] }) => void
  /**
   * This user's typing in the chat, and the uploads of media sent from it
   * ("sending photo", `followUploadActivity` over the attachments'
   * `activity`). Owned: disposed with the composer.
   */
  readonly reporter?: Pick<ComposeReporter, "followComposer" | "stopTyping" | "dispose"> & Partial<Pick<ComposeReporter, "beginActivity">>
  /** The chat's attachments and the session's loader. */
  readonly attachments?: { readonly model: LazyAttachments; readonly session: SessionAttachments }
}

/** One line for the reply and edit banners: the text, else what the message holds. */
const previewLine = (row: MessageRow): string => {
  const text = row.text.replace(/\s+/g, " ").trim()
  if (text) return text
  switch (row.media?.kind) {
    case "photo":
      return "Photo"
    case "video":
      return "Video"
    case "document":
      return "File"
    case "voice":
      return "Voice message"
    default:
      return "Message"
  }
}

export type ChatComposer = { readonly model: ComposerModel; dispose(): void }

/** The browser records a voice type the server takes (`VOICE_MIME_TYPES` in `@inline/platform`), without loading the recorder. */
const canRecordVoice = (): boolean =>
  typeof MediaRecorder !== "undefined" &&
  typeof navigator !== "undefined" &&
  !!navigator.mediaDevices?.getUserMedia &&
  ["audio/mp4", "audio/ogg;codecs=opus"].some((type) => MediaRecorder.isTypeSupported(type))

/** The composer's voice control, whose recorder (`voice-message.ts`) loads on the first start. */
const lazyVoice = (options: VoiceMessageOptions): VoiceControl & { dispose(): void } => {
  const state = signal<"idle" | "starting" | "recording" | "stopping">("idle")
  const elapsed = signal(0)
  const level = signal(0)
  const error = signal<string | null>(null)
  let real: VoiceMessage | undefined
  let loading: Promise<VoiceMessage | undefined> | undefined
  let stopMirror: (() => void) | undefined
  let disposed = false
  const load = () =>
    (loading ??= import("./voice-message").then(
      ({ VoiceMessage }) => {
        if (disposed) return undefined
        real = new VoiceMessage(options)
        const recorder = real.recorder
        const source = real
        stopMirror = effect(() => {
          state.set(recorder.state.get())
          elapsed.set(recorder.elapsed.get())
          level.set(recorder.level.get())
          error.set(source.error.get())
        })
        return real
      },
      () => {
        error.set("Couldn't start recording.")
        loading = undefined
        return undefined
      },
    ))
  return {
    supported: true,
    recorder: { state, elapsed, level },
    error,
    start: async () => {
      await (await load())?.start()
    },
    cancel: () => {
      error.set(null)
      real?.cancel()
    },
    clearError: () => {
      error.set(null)
      real?.clearError()
    },
    send: async () => (real ? real.send() : false),
    dispose: () => {
      disposed = true
      stopMirror?.()
      real?.dispose()
    },
  }
}

let outgoingModule: Promise<typeof import("@inline/composer/outgoing")> | undefined
/** Markdown and links on the way out (`prepareOutgoingText`): its own chunk, fetched once. */
const loadOutgoing = () =>
  (outgoingModule ??= import("@inline/composer/outgoing").catch((error: unknown) => {
    // A failed fetch is tried again by the next send.
    outgoingModule = undefined
    throw error
  }))

export const createChatComposer = (deps: ChatComposerDeps): ChatComposer => {
  // Fetch the send-time text processing while the chat opens.
  void loadOutgoing()
  const { chat } = deps
  const initial = chat.initialDraft()
  const peekRow = deps.peekRow
  const describeMessage = peekRow
    ? (messageId: MessageID): MessagePreview | null => {
        const row = chat.model.messageRow(messageId) ?? (peekRow(receivedMessageKey(chat.chatId, messageId)) as MessageRow | undefined)
        if (!row) return null
        const sender = row.out ? undefined : (peekRow(rowKey("user", row.fromId)) as UserRow | undefined)
        return { ...(sender ? { senderName: userShortName(sender) } : {}), text: previewLine(row) }
      }
    : undefined
  // Up in an empty composer edits the viewer's newest editable message (rule 10).
  const onEditLast = (): boolean => {
    const row = chat.model.lastEditableMessage()
    const messageId = row?.messageId
    if (!row || messageId === undefined) return false
    model.composer.startEdit({ messageId }, { text: row.text, ...(row.entities ? { entities: row.entities } : {}) })
    return true
  }
  const base: ComposerModelOptions = {
    // Typed Markdown and plain links become entities on the way out (Mac `ProcessEntities`).
    send: async (request) => {
      // Loaded since the chat opened (not on the first frame); resolved by the first send.
      // Without the chunk (offline on a first visit) the text goes as typed, never lost.
      const outgoing = await loadOutgoing().then(
        ({ prepareOutgoingText }) => prepareOutgoingText(request.text, request.entities),
        () => ({ text: request.text, entities: [...request.entities] }),
      )
      return chat.send({ ...request, text: outgoing.text, entities: outgoing.entities })
    },
    saveDraft: (text, entities, revision) => chat.saveDraft(text, entities, revision),
    safeUrl: deps.safeUrl,
    ...(initial ? { initial } : {}),
    ...(deps.sendKey ? { sendKey: deps.sendKey } : {}),
    ...(describeMessage ? { describeMessage } : {}),
    ...(deps.suggest ? { suggest: deps.suggest } : {}),
    onEditLast,
    onEscapeEmpty: deps.focusTimeline,
  }
  const attachments = deps.attachments
  const withFiles = attachments ? attachmentOptions(attachments.model, attachments.session, base) : base
  const reporter = deps.reporter
  const onAccepted = deps.onAccepted
  // "Send as Silent" for this chat while it is open (the Mac compose menu's option).
  const silent = signal(false)
  // Voice messages where the browser can record a type the server takes; the recorder's code
  // loads on the first click of the microphone.
  // The voice send takes the composer's reply; the model is made just below.
  let replyHolder: ComposerModel | undefined
  const voice =
    deps.voice && canRecordVoice()
      ? lazyVoice({
          ...deps.voice,
          chatId: chat.chatId,
          silent: () => silent.peek(),
          takeReply: () => {
            const reply = replyHolder?.composer.reply.peek()
            if (reply) replyHolder?.composer.setReply(null)
            return reply?.messageId
          },
        })
      : undefined
  const model: ComposerModel = createComposerModel({
    ...withFiles,
    silent: { value: silent, set: (on) => silent.set(on) },
    ...(voice ? { voice } : {}),
    send: async (request) => {
      // The message ends this user's typing at once (the Mac sends the stop with the message).
      if (request.kind === "send") reporter?.stopTyping()
      voice?.clearError()
      const outcome = await withFiles.send(request.kind === "send" && silent.peek() ? { ...request, silent: true } : request)
      if (outcome.status === "accepted" && request.kind === "send") onAccepted?.(request)
      return outcome
    },
  })
  replyHolder = model
  const disposers: Dispose[] = [
    ...(voice ? [() => voice.dispose()] : []),
    followDraft(chat, model.composer),
    deps.shell.registerComposer(deps.paneId, model),
    deps.unsaved.register(() => !model.empty.peek()),
    deps.unsaved.onFlush(() => model.composer.flushDraft()),
    ...(deps.actions ? [deps.actions.registerComposer(chat.chatId, model, deps.paneId)] : []),
    ...(reporter ? [reporter.followComposer(model.composer.doc), () => reporter.dispose()] : []),
    ...(attachments ? [attachments.session.registerWindow(chat.chatId, chat.model)] : []),
    ...(attachments && reporter?.beginActivity
      ? [attachments.session.followUploads(attachments.model.activity, { beginActivity: (kind) => reporter.beginActivity!(kind) })]
      : []),
  ]
  return {
    model,
    dispose: () => {
      for (const dispose of disposers.splice(0).reverse()) dispose()
      model.dispose()
    },
  }
}
