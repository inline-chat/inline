/**
 * Attachments for the chat panes of a session (`web/src/features/media/README.md`,
 * "What the chat pane does", and `composer/README.md`, "Attachments"),
 * with the model loaded on the first file. Framework-free.
 *
 * - `SessionAttachments` (one per session) loads `attachments-chunk.ts` when
 *   the first file arrives and then holds the session's `AttachmentDrafts`
 *   (attachments per chat, which outlive a composer). Optimistic rows go to
 *   the end of the chat's window in the same frame when the window is at
 *   the latest message (`placeRows`, from the chat models the panes
 *   register). The strips do not survive a reload, so files waiting in any
 *   chat are unsaved work (`unsaved`, through the shell's hook). A reply
 *   thread that turned out to be another chat, or none, gives its files to
 *   the one the pane goes to (`move`).
 *   `dispose()` on sign-out.
 * - `LazyAttachments` (one per composer) is the chat's `ComposerAttachments`
 *   before and after the chunk: empty until a file arrives, then the
 *   drafts' object for the chat. It is what `ComposerView` gets, so the
 *   Attach button is there in the first frame and nothing moves when the
 *   model arrives. Send waits for files handed over while the model loads
 *   (paste a picture, press Enter): the message goes with them, never ahead.
 * - `attachmentOptions(lazy, options)` is `withAttachments` for a lazy model:
 *   paste and drop add files, Send is enabled with attachments and no text,
 *   attachments go as `sendMedia`, and the attachment reasons have words.
 */

import type { MessageRow } from "@inline/core-protocol"
import type { ChatID, UserID } from "@inline/ids"
import { batch, computed, effect, signal, untracked, type Dispose, type ReadSignal } from "@inline/reactive"
import type { AttachmentDrafts, AttachmentsClient, ComposerAttachments, PendingAttachment, UploadActivity } from "../composer/attachments"
import type { ComposerModelOptions } from "../composer/model"
import { DropTarget } from "../composer/drop-target"
import { sendErrorText } from "../composer/text"
import type { AttachmentsChunk } from "./attachments-chunk"

/** The chunk as a loadable (`AppViews.attachments`). */
export type AttachmentsChunkSource = {
  readonly value: ReadSignal<AttachmentsChunk | undefined>
  load(): Promise<AttachmentsChunk | undefined>
}

/** A chat's window, for placing optimistic rows (`ChatModel` fits). */
export type AttachmentWindow = {
  readonly windowSub: number
  readonly window: ReadSignal<{ readonly atLatest: boolean }>
}

export type SessionAttachmentsOptions = {
  readonly chunk: AttachmentsChunkSource
  readonly client: AttachmentsClient
  readonly userId: UserID
  /**
   * The strip's view (`attachmentStripChunk.load` in the app, the chunk
   * table's `attachmentStrip`): started with the model on the first file, so
   * the two load side by side rather than one after the other.
   */
  readonly loadStripView?: () => unknown
  /** The model couldn't be loaded (offline before the first visit's cache), so these files were not attached: say so. */
  readonly onLoadFailed?: (files: readonly Blob[]) => void
}

export class SessionAttachments {
  readonly drafts: ReadSignal<AttachmentDrafts | undefined>
  readonly #options: SessionAttachmentsOptions
  readonly #drafts = signal<AttachmentDrafts | undefined>(undefined)
  readonly #windows = new Map<ChatID, AttachmentWindow[]>()
  #loading: Promise<AttachmentDrafts | undefined> | undefined
  #disposed = false

  constructor(options: SessionAttachmentsOptions) {
    this.#options = options
    this.drafts = { get: () => this.#drafts.get(), peek: () => this.#drafts.peek() }
  }

  /** Load the model and create the session's drafts (once), and the strip's view beside it. */
  load(): Promise<AttachmentDrafts | undefined> {
    const current = this.#drafts.peek()
    if (current || this.#disposed) return Promise.resolve(current)
    if (!this.#loading) this.#options.loadStripView?.()
    this.#loading ??= this.#options.chunk.load().then((chunk) => {
      this.#loading = undefined
      if (!chunk || this.#disposed) return undefined
      const drafts =
        this.#drafts.peek() ??
        chunk.createAttachmentDrafts({
          client: this.#options.client,
          userId: this.#options.userId,
          placeRows: (row) => this.#place(row),
        })
      this.#drafts.set(drafts)
      return drafts
    })
    return this.#loading
  }

  /** Whether files wait in some chat's strip, or for the model to load: a reload would drop them. */
  get unsaved(): boolean {
    return this.#loading !== undefined || (this.#drafts.peek()?.waiting ?? false)
  }

  /** Files that could not be attached because the model did not load. */
  loadFailed(files: readonly Blob[]): void {
    if (!this.#disposed) this.#options.onLoadFailed?.(files)
  }

  /** Words for an attachment reason, once the model is there (it is whenever one can occur). */
  errorText(reason: string): string | null {
    return this.#options.chunk.value.peek()?.attachmentSendErrorText(reason) ?? null
  }

  /** The chat's attachments for one composer. */
  forChat(chatId: ChatID): LazyAttachments {
    return new LazyAttachments(chatId, this)
  }

  /** The files waiting in one chat go to another, also those handed over while the model loads. */
  move(from: ChatID, to: ChatID): void {
    // After a send that waits for the same files has begun: they go with its words.
    if (this.#loading) void this.#loading.then((drafts) => queueMicrotask(() => drafts?.move(from, to)))
    else this.#drafts.peek()?.move(from, to)
  }

  /**
   * Report a chat's uploads through its compose reporter ("sending photo")
   * with the composer's `followUploadActivity`, from when the model's chunk
   * is there (nothing uploads before). Returns the dispose, which ends a
   * running activity.
   */
  followUploads(activity: ReadSignal<UploadActivity | null>, reporter: { beginActivity(kind: UploadActivity): () => void }): Dispose {
    let stop: Dispose | undefined
    const watch = effect(() => {
      const chunk = this.#options.chunk.value.get()
      if (!chunk || stop) return
      untracked(() => {
        stop = chunk.followUploadActivity(activity, reporter)
      })
    })
    return () => {
      watch()
      stop?.()
      stop = undefined
    }
  }

  /** A pane shows this chat's window: optimistic media rows join its end. */
  registerWindow(chatId: ChatID, window: AttachmentWindow): Dispose {
    const list = this.#windows.get(chatId) ?? []
    list.push(window)
    this.#windows.set(chatId, list)
    return () => {
      const current = this.#windows.get(chatId)
      const index = current?.indexOf(window) ?? -1
      if (index >= 0) current?.splice(index, 1)
      if (current?.length === 0) this.#windows.delete(chatId)
    }
  }

  dispose(): void {
    if (this.#disposed) return
    this.#disposed = true
    this.#drafts.peek()?.dispose()
    this.#drafts.set(undefined)
    this.#windows.clear()
  }

  #place(row: MessageRow): { row: MessageRow; appendTo?: readonly number[] } {
    const window = this.#windows.get(row.chatId)?.at(-1)
    return window && window.window.peek().atLatest ? { row, appendTo: [window.windowSub] } : { row }
  }
}

const noItems: readonly PendingAttachment[] = Object.freeze([])

export class LazyAttachments implements ComposerAttachments {
  readonly chatId: ChatID
  readonly items: ReadSignal<readonly PendingAttachment[]>
  readonly hasAttachments: ReadSignal<boolean>
  readonly notice: ReadSignal<string | null>
  /** The strongest upload of a sent attachment still running (`followUploadActivity` reports it), or null. */
  readonly activity: ReadSignal<UploadActivity | null>
  /** The drafts' object for this chat, once the model is there: with what was attached here earlier, or came from another chat. */
  readonly inner: ReadSignal<ComposerAttachments | undefined>
  readonly #session: SessionAttachments
  /** The last files handed over while the model loads: true once they are in the strip. */
  #arrival: Promise<boolean> | undefined
  readonly #arriving = signal(false)

  constructor(chatId: ChatID, session: SessionAttachments) {
    this.chatId = chatId
    this.#session = session
    this.inner = computed(() => session.drafts.get()?.forChat(chatId))
    this.items = computed(() => this.inner.get()?.items.get() ?? noItems)
    this.hasAttachments = computed(() => this.#arriving.get() || (this.inner.get()?.hasAttachments.get() ?? false))
    this.notice = computed(() => this.inner.get()?.notice.get() ?? null)
    this.activity = computed(() => this.inner.get()?.activity?.get() ?? null)
  }

  add(files: readonly Blob[]): void {
    if (files.length === 0) return
    const inner = this.inner.peek()
    if (inner) {
      inner.add(files)
      return
    }
    const arrival: Promise<boolean> = this.#session.load().then((drafts) => {
      batch(() => {
        drafts?.forChat(this.chatId).add(files)
        if (this.#arrival === arrival) {
          this.#arrival = undefined
          this.#arriving.set(false)
        }
      })
      if (!drafts) this.#session.loadFailed(files)
      // None of them taken (too large, empty): the strip's notice says why, and the message stays.
      return this.items.peek().length > 0
    })
    this.#arrival = arrival
    this.#arriving.set(true)
  }

  remove(id: Parameters<ComposerAttachments["remove"]>[0]): void {
    this.inner.peek()?.remove(id)
  }

  retry(id: Parameters<ComposerAttachments["retry"]>[0]): void {
    this.inner.peek()?.retry(id)
  }

  dismissNotice(): void {
    this.inner.peek()?.dismissNotice()
  }

  send(request: Parameters<ComposerAttachments["send"]>[0]): ReturnType<ComposerAttachments["send"]> {
    const inner = this.inner.peek()
    if (inner) return inner.send(request)
    return Promise.resolve({ status: "rejected", reason: "invalid" })
  }

  wrapSend(textSend: Parameters<ComposerAttachments["wrapSend"]>[0]): ReturnType<ComposerAttachments["wrapSend"]> {
    let wrapped: { inner: ComposerAttachments; send: ReturnType<ComposerAttachments["wrapSend"]> } | undefined
    const send: ReturnType<ComposerAttachments["wrapSend"]> = (request) => {
      const inner = this.inner.peek()
      if (!inner) return Promise.resolve(textSend(request))
      if (wrapped?.inner !== inner) wrapped = { inner, send: inner.wrapSend(textSend) }
      return wrapped.send(request)
    }
    return (request) => {
      // An edit takes no files; a text without any waits for nothing.
      const arrival = request.kind === "send" ? this.#arrival : undefined
      if (!arrival) return send(request)
      return arrival.then((arrived) => (arrived ? send(request) : { status: "rejected", reason: "attachmentFailed" }))
    }
  }

  /** Nothing to release here: the session's drafts own the chat's attachments. */
  dispose(): void {}

  discardAll(): void {
    this.inner.peek()?.discardAll()
  }
}

/** `withAttachments` over a lazy model: what the composer model needs for files. */
export const attachmentOptions = (
  attachments: LazyAttachments,
  session: SessionAttachments,
  options: ComposerModelOptions,
): ComposerModelOptions => {
  const describe = options.errorText ?? sendErrorText
  return {
    ...options,
    send: attachments.wrapSend(options.send),
    onFiles: (files) => {
      attachments.add(files)
      options.onFiles?.(files)
    },
    hasAttachments: attachments.hasAttachments,
    errorText: (reason, editing) => session.errorText(reason) ?? describe(reason, editing),
  }
}

/**
 * Files dragged over a chat pane go to the chat's attachments, also while a
 * message is being edited: as on the Mac (`GlassComposeAppKit.handleFileDrop`
 * checks only `canMutateDraft`), the file joins the strip, Save sends only
 * the edit, and the file goes with the next message. Without attachments the
 * pane takes no files.
 */
export const chatDropTarget = (attachments: Pick<ComposerAttachments, "add"> | undefined): DropTarget =>
  new DropTarget({
    onFiles: (files) => attachments?.add(files),
    enabled: () => attachments !== undefined,
  })
