/**
 * The composer for one open chat: `createComposerModel` fed from the chat
 * (send, draft save, the draft restored synchronously when the chat is
 * resident, and a draft that arrives later), registered with the shell for
 * focus and with the unsaved-work tracker for the service worker's reload
 * check and the `pagehide` flush. Framework-free; the pane view creates it
 * with `createModel` per chat, and disposing it flushes the pending draft and
 * leaves an unfinished edit and the reply target with the session, for the
 * composer that shows the chat next, also after a reload (`DraftSaves`).
 *
 * Also, when given: `@` suggestions (`suggest`, from `ChatMentions`), the
 * check after a send or an edit with mentions (`onAccepted`), this user's
 * typing (`reporter`: typing on edits, a stop on send and when the composer
 * empties; owned and disposed here; with attachments also "sending photo"
 * while a sent file uploads), and attachments (`attachments`: paste,
 * drop and the Attach button, sent as media).
 */

import { createChatText, prepareOutgoingText, type ChatText } from "@inline/composer"
import { rowKey, type Entity, type MessageRow, type UserRow } from "@inline/core-protocol"
import { messagePreview, userShortName } from "@inline/chat-ui"
import type { ChatID, MessageID } from "@inline/ids"
import { computed, effect, untracked, type Dispose, type ReadSignal } from "@inline/reactive"
import type { PaneId } from "@inline/view"
import { receivedMessageKey, type ComposerSendRequest, type UnfinishedEdit } from "@inline/view/features"
import { editOf } from "./message-actions"
import { followUploadActivity, withAttachments, type AttachmentSendRequest, type ComposerAttachments } from "../composer/attachments"
import type { SuggestFn } from "../composer/autocomplete"
import { createComposerModel, type ComposerModel, type ComposerModelOptions, type MessagePreview } from "../composer/model"
import type { ComposeReporter } from "../typing/outgoing"
import type { SessionAttachments } from "./chat-attachments"
import type { SendKey } from "../settings/preferences"
import type { UnsavedWork } from "../../app/unsaved-work"
import { followDraft, type OpenChat } from "./chat-pane-model"
import { newVoiceMessage, type VoiceMessageOptions } from "./voice-message"

export type ChatComposerDeps = {
  readonly chat: OpenChat
  readonly paneId: PaneId
  readonly safeUrl: (url: string) => string | null
  /** The shell's focus registry (`ShellModel` fits). */
  readonly shell: {
    registerComposer(paneId: PaneId, composer: Pick<ComposerModel, "focus" | "focused">): () => void
  }
  /** Unsaved work (`UnsavedWork` fits). */
  readonly unsaved: Pick<UnsavedWork, "register" | "onFlush" | "track">
  /** Escape in an empty composer: focus the message list. */
  readonly focusTimeline: () => void
  /** Page Up and Page Down in the composer: move the message list. */
  readonly pageTimeline?: (direction: "up" | "down") => void
  /** The send key preference (`preferences.sendKey`), followed live. Default Enter. */
  readonly sendKey?: ReadSignal<SendKey>
  /** Voice messages: the client and viewer to send them as (`VoiceMessage`). Absent: no microphone button. */
  readonly voice?: {
    readonly client: VoiceMessageOptions["client"]
    readonly userId: VoiceMessageOptions["userId"]
    readonly placeRow?: VoiceMessageOptions["placeRow"]
    readonly onStart?: VoiceMessageOptions["onStart"]
  }
  /** Reply and Edit from message actions reach this composer while its pane shows the chat (`MessageActions`). */
  readonly actions?: { registerComposer(chatId: OpenChat["chatId"], composer: ComposerModel, paneId?: PaneId): Dispose }
  /** The session's rows, for the reply and edit banners (`store.rowByKey`, read inside a computed). */
  readonly row?: (key: ReturnType<typeof rowKey>) => unknown
  /** Have a message's row for as long as it is replied to or edited: the list may be far from it. */
  readonly keepMessage?: (messageId: MessageID) => Dispose
  /** Rows for the active `@` trigger (`ChatMentions.suggest`). */
  readonly suggest?: SuggestFn
  /** What a slash command takes (`ChatCommands.hint`). */
  readonly commandHint?: ComposerModelOptions["commandHint"]
  /** A send or an edit was accepted: the mention check (`ChatMentions.afterSend`). `before`: what the edited message had. */
  readonly onAccepted?: (request: { readonly text: string; readonly entities?: ComposerSendRequest["entities"]; readonly before?: readonly Entity[] }) => void
  /**
   * This user's typing in the chat, and the uploads of media sent from it
   * ("sending photo", `followUploadActivity` over the attachments'
   * `activity`). Owned: disposed with the composer.
   */
  readonly reporter?: Pick<ComposeReporter, "followComposer" | "stopTyping" | "dispose"> & Partial<Pick<ComposeReporter, "beginActivity">>
  /** The chat's attachments and the session that keeps them. */
  readonly attachments?: { readonly model: ComposerAttachments; readonly session: Pick<SessionAttachments, "registerWindow"> }
}

export type ChatComposer = { readonly model: ComposerModel; dispose(): void }

/** The server refuses a longer text (`messageTextLimits.ts` there, UTF-16 units): it would be a failed message no retry can send. */
export const MAX_MESSAGE_LENGTH = 100_000

/** The newest text of each chat of a session, for the composers that show it one after another: the stored draft may be behind it. */
const texts = new WeakMap<OpenChat["drafts"], Map<ChatID, ChatText>>()
const chatTextOf = ({ drafts, chatId }: OpenChat): ChatText => {
  let chats = texts.get(drafts)
  if (!chats) texts.set(drafts, (chats = new Map()))
  let text = chats.get(chatId)
  if (!text) chats.set(chatId, (text = createChatText()))
  return text
}

export const createChatComposer = (deps: ChatComposerDeps): ChatComposer => {
  const { chat } = deps
  chat.drafts.recall(chat.chatId)
  const chatText = chatTextOf(chat)
  const initial = chat.initialDraft()
  const rowOf = deps.row
  const findMessage = (messageId: MessageID) =>
    (rowOf?.(receivedMessageKey(chat.chatId, messageId)) as MessageRow | undefined) ?? chat.model.messageRow(messageId)
  const describeMessage = rowOf
    ? (messageId: MessageID): MessagePreview | null => {
        const row = findMessage(messageId)
        if (!row) return null
        const sender = row.out ? undefined : (rowOf(rowKey("user", row.fromId)) as UserRow | undefined)
        return { ...(sender ? { senderName: userShortName(sender) } : {}), text: messagePreview(row), message: row }
      }
    : undefined
  // Up in an empty composer edits the viewer's newest editable message.
  const onEditLast = (): boolean => {
    const row = chat.model.lastEditableMessage()
    const messageId = row?.messageId
    if (!row || messageId === undefined) return false
    model.composer.startEdit(...editOf(row, messageId))
    return true
  }
  const base: ComposerModelOptions = {
    // Typed Markdown and plain links become entities on the way out (Mac `ProcessEntities`).
    send: (request) => chat.send({ ...request, ...prepareOutgoingText(request.text, request.entities) }),
    saveDraft: (text, entities, revision, unseen) => chat.saveDraft(text, entities, revision, unseen),
    chatText,
    safeUrl: deps.safeUrl,
    ...(initial ? { initial } : {}),
    storedKnown: chat.model.draftKnown.peek(),
    ...(deps.sendKey ? { sendKey: deps.sendKey } : {}),
    ...(describeMessage ? { describeMessage } : {}),
    ...(deps.suggest ? { suggest: deps.suggest } : {}),
    ...(deps.commandHint ? { commandHint: deps.commandHint } : {}),
    onEditLast,
    onEscapeEmpty: deps.focusTimeline,
    ...(deps.pageTimeline ? { onPageKey: deps.pageTimeline } : {}),
  }
  const attachments = deps.attachments
  const withFiles = attachments ? withAttachments(base, attachments.model) : base
  const reporter = deps.reporter
  const onAccepted = deps.onAccepted
  // "Send as Silent" for this chat (the Mac compose menu's option), kept for the session.
  const silent = chat.drafts.silent(chat.chatId)
  const { leftReplies } = chat.drafts
  const bringToLatest = () => {
    if (!chat.disposed) chat.timeline.userSent()
  }
  const voice = deps.voice
    ? newVoiceMessage({
        ...deps.voice,
        placeRow: (row) => {
          // Once the row is in the list, in this same task: the list goes to it, as for text.
          queueMicrotask(bringToLatest)
          return deps.voice?.placeRow?.(row) ?? { row }
        },
        chatId: chat.chatId,
        silent: () => silent.peek(),
        takeReply: () => {
          const reply = model.composer.reply.peek()
          if (reply) model.composer.setReply(null)
          // Also when the chat was left while the recording was on its way.
          leftReplies.delete(chat.chatId)
          return reply?.messageId
        },
      })
    : undefined
  const model: ComposerModel = createComposerModel({
    ...withFiles,
    silent: { value: silent, set: (on) => silent.set(on) },
    ...(voice ? { voice } : {}),
    send: async (request) => {
      if (request.text.length > MAX_MESSAGE_LENGTH) return { status: "rejected", reason: "tooLong" }
      // The message ends this user's typing at once (the Mac sends the stop with the message).
      if (request.kind === "send") {
        reporter?.stopTyping()
        // A reply another pane left here was for the draft this sends.
        leftReplies.delete(chat.chatId)
      }
      voice?.clearError()
      // Files are in the list only once the core took them, after this call: the attachments say when.
      const outgoing: AttachmentSendRequest = {
        ...request,
        ...(request.kind === "send" && silent.peek() ? { silent: true } : {}),
        onShown: bringToLatest,
      }
      // Read now: the edit shows in the row before the core has taken it.
      const before = request.edit ? (findMessage(request.edit.messageId)?.entities ?? []) : undefined
      // Counted from the key press: the composer is empty from here on, and a reload now would lose the message.
      const outcome = await deps.unsaved.track(Promise.resolve(withFiles.send(outgoing)))
      // Refused after the chat was left: nothing on screen holds the text.
      if (outcome.status !== "accepted" && closed) {
        if (request.edit) {
          chat.model.keepUnfinishedEdit({ ...request.edit, text: request.text, entities: request.entities })
        } else if (request.replyTo && chatText.shown.length === 0 && !leftReplies.has(chat.chatId)) {
          // The text becomes the draft again. A composer that shows the chat takes both back itself (`ChatText`).
          chat.model.keepLeftReply(request.replyTo.messageId)
        }
      }
      if (outcome.status === "accepted") {
        if (request.kind === "send") chat.model.draftSent(request.revision)
        onAccepted?.({ text: request.text, ...(request.entities ? { entities: request.entities } : {}), ...(before ? { before } : {}) })
      }
      return outcome
    },
  })
  let closed = false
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
      ? [followUploadActivity(attachments.model.activity, { beginActivity: (kind) => reporter.beginActivity!(kind) })]
      : []),
  ]
  const unfinished = chat.model.takeUnfinishedEdit()
  if (unfinished) {
    const { messageId, mayBeEmpty } = unfinished
    const row = chat.model.messageRow(messageId)
    const [target, content] = row ? editOf(row, messageId) : [{ messageId, ...(mayBeEmpty ? { mayBeEmpty } : {}) }, null]
    model.composer.startEdit(target, unfinished, content)
  }
  // Behind an edit, it waits with the draft. A message deleted
  // meanwhile shows as in a composer that stayed open: a banner with no preview, which can be dismissed.
  const replyTo = leftReplies.get(chat.chatId)
  leftReplies.delete(chat.chatId)
  if (replyTo) model.composer.setReply({ messageId: replyTo })
  const { editing, doc, sending, reply } = model.composer
  const { keepMessage } = deps
  if (keepMessage) {
    for (const about of [editing, reply]) {
      const id = computed(() => about.get()?.messageId)
      disposers.push(
        effect(() => {
          const messageId = id.get()
          return messageId === undefined ? undefined : untracked(() => keepMessage(messageId))
        }),
      )
    }
  }
  const unfinishedEdit = (): UnfinishedEdit | undefined => {
    const edit = editing.peek()
    if (!edit) return undefined
    const { text, entities } = doc.peek()
    return { ...edit, text, entities }
  }
  // Not a reply on its way with files: the send keeps it if it is refused.
  const waitingReply = (): MessageID | undefined => (editing.peek() || !sending.peek() ? reply.peek()?.messageId : undefined)
  // On the device from here on, for a page that closes with the chat open.
  const held = chat.drafts.hold(chat.chatId, () => {
    const edit = unfinishedEdit()
    const replyTo = waitingReply()
    return { ...(edit ? { edit } : {}), ...(replyTo ? { reply: replyTo } : {}) }
  })
  disposers.push(
    held.release,
    effect(() => {
      if (editing.get()) doc.get()
      reply.get()
      sending.get()
      silent.get()
      untracked(held.changed)
    }),
  )
  return {
    model,
    dispose: () => {
      closed = true
      const edit = unfinishedEdit()
      if (edit) chat.model.keepUnfinishedEdit(edit)
      const replyTo = waitingReply()
      if (replyTo) chat.model.keepLeftReply(replyTo)
      for (const dispose of disposers.splice(0).reverse()) dispose()
      model.dispose()
    },
  }
}
