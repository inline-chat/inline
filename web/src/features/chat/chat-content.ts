/**
 * Message content for one pane's message list: the content environment
 * (`createContentEnv`) the views in `web/src/features/content/` draw from.
 *
 * One `ChatContent` per pane (the pane outlives chat switches), so the
 * environment's identity is stable; its handlers act on whichever chat the
 * pane shows when they fire. Framework-free.
 *
 * - **Media**: the session's real media layer (`createCoreMediaSources`, one
 *   per session: `mediaSources`) instead of the CDN stand-in, and a
 *   visibility controller per pane on the timeline's scroll container
 *   (`scroller`), so held media subscribes when it first shows and media near
 *   the viewport is hinted to the core.
 * - **Handlers and names** (`content-handlers.ts`): bot buttons to the
 *   session's `invokeAction`, forms to the chat model's `submitForm`, photos
 *   and videos to the media viewer, links, replies, compose. The options
 *   below are what they act through.
 */

import type { FormSubmissionValue, MessageRowId, rowKey } from "@inline/core-protocol"
import type { ChatID, UserID } from "@inline/ids"
import type { Dispose } from "@inline/reactive"
import type { ToastTone } from "@inline/ui"
import type { Destination, OpenIntent } from "@inline/view"
import type { ActionHandle } from "@inline/view/features"
import { createContentEnv, type ContentEnv, type FormAnswers, type MediaSources, type OpenMediaInput, type RowDownloads } from "../content"
import type { VoicePlayback } from "../content/voice-playback"
import { contentHandlers, contentNames } from "./content-handlers"
import type { ConfirmRequest } from "./message-actions"

/** A timeline's visibility hints (`MediaVisibility` fits). */
export type ContentVisibility = { attach(container: Element): Dispose; dispose(): void }

/** The session's media layer as the pane uses it (`CoreMediaSources` fits). */
export type PaneMediaSources = MediaSources & { createVisibility?(): ContentVisibility }

export type ContentToast = {
  readonly title: string
  readonly description?: string
  readonly tone?: ToastTone
  readonly action?: { readonly label: string; readonly onAction: () => void }
}

export type ChatContentOptions = {
  /** The session's rows, for names (`store.peekRow`). */
  readonly peekRow: (key: ReturnType<typeof rowKey>) => unknown
  readonly userId: UserID
  /** The chat the pane shows now (handlers act on it). */
  readonly currentChatId: () => ChatID | undefined
  readonly open: (destination: Destination, intent?: OpenIntent) => void
  /** Open the viewer's chat with a person. */
  readonly openPerson: (userId: UserID) => void
  /** Whether reply threads open beside the chat (`preferences.replyThreadsInSidePane`). */
  readonly threadsInSidePane: () => boolean
  readonly parseAppLink: (href: string) => Destination | undefined
  readonly openExternal: (url: string) => void
  readonly copyText: (text: string, html?: string) => void
  /** Put text in the pane's composer without sending (prompt suggestions, compose buttons). */
  readonly compose?: (text: string) => void
  /** The session's media layer. Default: the CDN stand-in. */
  readonly mediaSources?: PaneMediaSources
  /** A bot button's callback (`session.actions.invokeAction` for the row). */
  readonly invokeAction?: (rowId: MessageRowId, actionId: string) => ActionHandle | undefined
  /** A form's submit (`ChatModel.submitForm` for the row). */
  readonly submitForm?: (rowId: MessageRowId, formId: string, values: readonly FormSubmissionValue[]) => ActionHandle | undefined
  /** Ask first (the shell's confirmation alert). Without it, a button with a confirm step runs at once. */
  readonly confirm?: (request: ConfirmRequest) => void
  /** Show a toast. */
  readonly toast?: (toast: ContentToast) => void
  /** Open the media viewer at this media, over the media layer the content uses. */
  readonly openMedia?: (input: OpenMediaInput, sources: MediaSources) => void
  /** What is typed in bots' forms, kept for the session. */
  readonly forms?: FormAnswers
  /** The session's file downloads. */
  readonly downloads?: RowDownloads
  /** The session's voice player: a note goes on when its chat is left. Default: one that ends with this content. */
  readonly playback?: VoicePlayback
}

export class ChatContent {
  /** The list's content environment: the same object for the pane's life. */
  readonly env: ContentEnv
  readonly #visibility: ContentVisibility | undefined
  readonly #ownPlayback: VoicePlayback | undefined
  #scroller: Element | undefined
  #detachVisibility: Dispose | undefined
  #disposed = false

  constructor(options: ChatContentOptions) {
    const sources = options.mediaSources
    this.env = createContentEnv({
      handlers: contentHandlers(options, () => this.env.sources),
      names: contentNames(options.peekRow),
      me: options.userId,
      downloads: options.downloads,
      ...(options.forms ? { forms: options.forms } : {}),
      ...(sources ? { sources } : {}),
      ...(options.playback ? { playback: options.playback } : {}),
    })
    this.#ownPlayback = options.playback ? undefined : this.env.playback
    this.#visibility = sources?.createVisibility?.()
  }

  /**
   * Part for the timeline's scroll container (the element whose viewport
   * decides what is visible): the media layer's visibility hints for this
   * pane attach to it.
   */
  readonly scroller = (element: Element): Dispose => {
    this.#detachVisibility?.()
    this.#scroller = element
    this.#detachVisibility = this.#visibility?.attach(element)
    return () => {
      if (this.#scroller !== element) return
      this.#scroller = undefined
      this.#detachVisibility?.()
      this.#detachVisibility = undefined
    }
  }

  dispose(): void {
    if (this.#disposed) return
    this.#disposed = true
    this.#detachVisibility?.()
    this.#visibility?.dispose()
    this.env.previews.dispose()
    this.#ownPlayback?.dispose()
  }
}
