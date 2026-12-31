/**
 * The signed-in window's own state: the split between the sidebar and the
 * pane area (sizes and collapse persisted per account), the toasts, the
 * window-level status surface, and the focus targets the commands move
 * between. Framework-free; the shell view creates one per session with
 * `createModel` and hands it DOM elements through `attach` refs.
 *
 * It implements the session's view hooks (focus sidebar, focus composer,
 * toggle sidebar, quick search) and the runtime's shell hooks (type to
 * focus, restore focus after a removed element lost it).
 *
 * Per session it also owns: the find commands (Mod+F, Mod+G, Mod+Shift+G)
 * acting on the focused pane's `ChatFind`; the media layer; the attachments
 * (`SessionAttachments`); the file downloads; the voice player with the small
 * player's state (`NowPlaying`); and the media viewer (`MediaViewerHost`).
 */

import type { ChatID } from "@inline/ids"
import { batch, computed, effect, signal, untracked, type Dispose, type ReadSignal } from "@inline/reactive"
import { SplitViewController, ToastQueue, type SplitViewState } from "@inline/ui"
import {
  closePageCommand,
  emptyDestination,
  isEmptyField,
  navigationCommandIds,
  type Destination,
  type DestinationKind,
  type HistoryEntry,
  type FocusRegion,
  type PaneId,
  opensInWindow,
} from "@inline/view"
import { destinationChatId, messageRowActions, type AccountSession, type MessageTarget } from "@inline/view/features"
import { toPngBlob, writeClipboardImage, type ClipboardImageEnv } from "@inline/platform"
import { SessionAttachments } from "../features/chat/chat-attachments"
import type { ChatFind } from "../features/chat/chat-find"
import { formGone } from "../features/chat/form-gone"
import { FileDownloads, messageFileBlob } from "../features/chat/download"
import { FormAnswers } from "../features/content/form-answers"
import { MediaViewerHost, type MediaViewerChunkSource, type ViewerKeyboard } from "../features/chat/media-viewer-host"
import { MessageActions, messageRowRect } from "../features/chat/message-actions"
import { registerFindCommands } from "../features/find/commands"
import { selectedContent, toClip } from "../features/chat/clipboard"
import { chatSelectionText } from "../features/find/selection"
import type { ComposerModel } from "../features/composer/model"
import { NewThread } from "../features/new-thread/new-thread"
import { type HeldTyping, holdTyping } from "../features/composer/hold-typing"
import { listenTypeAnywhere } from "../features/composer/type-anywhere"
import type { QuickSearchWiring } from "../features/quick-search/wiring"
import type { ChatCandidate } from "@inline/view/quick-search"
import { FolderEditor } from "../features/sidebar/folder-editor"
import { VoicePlayback } from "../features/content/voice-playback"
import { followMediaSession } from "../features/now-playing/media-session"
import { NowPlaying } from "../features/now-playing/now-playing"
import { SidebarHandle } from "../features/sidebar/handle"
import type { SidebarTypingSource } from "../features/sidebar/activity"
import type { SidebarOpenEvent } from "../features/sidebar/sidebar-controller"
import type { EmojiEngine } from "../features/emoji"
import { MentionPeople } from "../features/mentions/mention-people"
import { createCoreMediaSources, type CoreMediaSources } from "../features/media/sources"
import { createComposeActivityIndex, type ComposeActivityIndex } from "../features/typing/typing-model"
import { cameFromChat, openThreadEdit } from "./chat-info-pane"
import { createSessionEmoji, type SessionEmoji } from "./emoji-session"
import { focusWithoutScroll, KEPT_FORM_ATTRIBUTE, regionOf } from "./focus"
import { watchKeyboard } from "./keyboard-cover"
import { NARROW_WIDTH } from "./narrow"
import { paneViewKind } from "./pane-registry"
import { layoutStorageKey, type AppRuntime } from "./runtime"
import { statusSurface, type StatusSurface } from "./status"

export const SIDEBAR_PANE = "sidebar"
/** The toasts' distance from the message list's inline-end and block-end edges (the kit's advice for that container). */
export const TOAST_OFFSET = { inline: 12, block: 12 } as const
export const MAIN_PANE = "main"

/** Mac `Theme.swift`: sidebar 240 by default, 180 to 340. */
export const sidebarPaneSpec = {
  id: SIDEBAR_PANE,
  size: 240,
  minSize: 180,
  maxSize: 340,
  collapsible: true,
  label: "Resize sidebar",
} as const

/**
 * Pages opened over what the user was doing: Escape leaves
 * them, as the strip's Back does, and leaving loses nothing. A space's page is not one: an invitation's
 * address or a group being edited is only in the page.
 */
const pageKinds: ReadonlySet<DestinationKind> = new Set([
  "chatInfo",
  "settings",
  "newThread",
  "createSpace",
  "user",
  "invite",
  "joinSpace",
])
export const isPage = (destination: Destination): boolean => pageKinds.has(destination.kind)

/** Pages that keep their form for the session (`page-forms.ts`): Escape leaves them from a field with text too. */
const keptFormKinds: ReadonlySet<DestinationKind> = new Set(["newThread", "createSpace"])

/** The chat whose messages a destination shows. */
const shownChat = (destination: Destination | undefined): ChatID | undefined =>
  destination && paneViewKind(destination) === "chat" ? destinationChatId(destination) : undefined

/** Whether a page belongs to what was there before it: Back leads there, not to the list. */
const openedFrom = (destination: Destination, before: Destination): boolean => {
  if (before.kind === "empty") return false
  if (destination.kind === "thread") return destination.parentChatId === destinationChatId(before)
  return isPage(destination) || destination.kind === "space" || (paneViewKind(before) === "chat" && shownChat(destination) === shownChat(before))
}

/** Whether a field of the form has another text than it came with. */
const typedIn = (form: HTMLFormElement | null | undefined): boolean =>
  Array.from(form?.elements ?? []).some((element) => {
    const { value, defaultValue } = element as Partial<HTMLInputElement>
    return defaultValue !== undefined && value !== defaultValue
  })

const layoutVersion = 1

type StoredLayout = { v: typeof layoutVersion; split: SplitViewState }

const readLayout = (raw: string | null | undefined): Partial<SplitViewState> | undefined => {
  if (!raw) return undefined
  try {
    const value = JSON.parse(raw) as Partial<StoredLayout> | null
    if (!value || value.v !== layoutVersion || typeof value.split !== "object" || value.split === null) return undefined
    const sizes = typeof value.split.sizes === "object" && value.split.sizes !== null ? value.split.sizes : {}
    const collapsed = Array.isArray(value.split.collapsed)
      ? value.split.collapsed.filter((id): id is string => typeof id === "string")
      : []
    return { sizes, collapsed }
  } catch {
    return undefined
  }
}

export type ShellModelOptions = {
  readonly runtime: Pick<AppRuntime, "attachShell" | "storage"> & Partial<Pick<AppRuntime, "keptComposers" | "unsavedWork">>
  readonly session: AccountSession
  /** Schedules work for the next frame (after a collapsed sidebar is shown again). */
  readonly nextFrame?: (fn: () => void) => void
  readonly toasts?: ToastQueue
  /**
   * Quick Search for the session: loads its code and returns the wiring
   * function (`wireQuickSearch` bound to the options). It is not in the
   * initial bundle: `loadQuickSearch()` runs after the first paint, or on
   * the first Mod+K. Without it the command says it is not available.
   */
  readonly quickSearch?: () => Promise<(session: AccountSession) => QuickSearchWiring>
  /** The document, for type anywhere to focus the composer. Omitted in tests. */
  readonly document?: Document
  /** Write text to the clipboard (Copy Text, Copy Message Link). */
  readonly copyText?: (text: string, html?: string) => Promise<boolean> | void
  readonly openExternal?: (url: string) => void
  /** This page's origin, for message links. Default the app's. */
  readonly origin?: string
  /** Whether reply threads open beside the chat (`preferences.replyThreadsInSidePane`). */
  readonly threadsInSidePane?: () => boolean
  /** The media viewer's chunk. Without it, photos do not open. */
  readonly mediaViewerChunk?: MediaViewerChunkSource
  /** The app's keyboard, for the viewer's modal layer. */
  readonly keyboard?: ViewerKeyboard
}

/** A pane's find, while that pane shows a chat. */
type PaneFind = { readonly find: ChatFind; readonly timeline: () => Element | null }

/** What a focusable region registers: a function that focuses it and says whether it did. */
export type FocusTarget = () => boolean

/** The composer as the shell sees it (`ComposerModel` fits). */
export type ShellComposer = Pick<ComposerModel, "focus" | "focused"> & {
  /** For text put in the composer without sending (a bot's compose button, a prompt suggestion). */
  readonly composer?: Pick<ComposerModel["composer"], "insertText">
}

export class ShellModel {
  readonly session: AccountSession
  readonly split: SplitViewController
  readonly toasts: ToastQueue
  readonly sidebarCollapsed: ReadSignal<boolean>
  /** The window-level surface for the session's status. */
  readonly surface: ReadSignal<StatusSurface>
  /** Settings has the window to itself: the focused pane is at a settings page. The panes wait in the workspace. */
  readonly settingsOpen: ReadSignal<boolean>
  /** Quick Search, wired to this session once its code has loaded; the shell mounts its palette. */
  readonly quickSearch: ReadSignal<QuickSearchWiring | undefined>
  /** For "focus sidebar": the sidebar view binds it. */
  readonly sidebarHandle = new SidebarHandle()
  /** Message actions for the session: the hooks, the row actions, the reaction picker and delete confirmation. */
  readonly messageActions: MessageActions
  /** True once the sidebar can say "no chats" rather than "loading": the list is answered, and the account's chats have reached this device. */
  readonly sidebarReady: ReadSignal<boolean>
  /** The account's chats could not be loaded and this device has none. `session.retrySync()` asks again. */
  readonly sidebarFailed: ReadSignal<boolean>
  /** The focused pane's find in chat, while it shows a chat: what Mod+F, Mod+G and Mod+Shift+G act on. */
  readonly findTarget: ReadSignal<ChatFind | undefined>
  /** Attachments for the session's composers. */
  readonly attachments: SessionAttachments
  /** The session's media layer: one set of subscriptions and object URLs shared by every pane. */
  readonly mediaSources: CoreMediaSources
  /** The session's file downloads: every place that saves a file shows the same ones. */
  readonly downloads: FileDownloads
  /** What is typed in bots' forms: it outlives the chat's view, not the page. */
  readonly forms: FormAnswers
  /** The session's voice player: a voice message plays on when its chat is left. */
  readonly playback: VoicePlayback
  /** What the small player shows while the message that plays is not on screen. */
  readonly nowPlaying: NowPlaying
  /** The media viewer (its chunk loads on the first photo opened). */
  readonly mediaViewer: MediaViewerHost | undefined
  /** Emoji for this account: the reaction picker, the composer's `:` list and button, recents. */
  readonly emoji: SessionEmoji
  /** Who composers can `@` besides the people of their chat. Nothing is asked for before the first `@`. */
  readonly mentionPeople: MentionPeople
  /** Names a folder in the sidebar. */
  readonly folderEditor: FolderEditor
  /** The emoji table once loaded (reaction chips' names, `MessageRowContext.emojiEngine`); undefined before. */
  readonly emojiEngine: ReadSignal<EmojiEngine | undefined>
  /** Who is composing in each chat, for the sidebar's rows: one `composeActions` subscription for the session. */
  readonly composeActivity: ComposeActivityIndex
  /** `SidebarView`'s `typingFor`: the row's chat's activity. */
  readonly typingFor: SidebarTypingSource

  readonly #options: ShellModelOptions
  readonly #composers = new Map<PaneId, ShellComposer>()
  /** The chat each composer was registered for: the pane may already be opening another. */
  readonly #composerChats = new WeakMap<ShellComposer, ChatID>()
  readonly #timelines = new Map<PaneId, FocusTarget>()
  readonly #paneFrames = new Map<PaneId, FocusTarget>()
  readonly #detach: (() => void)[] = []
  readonly #quickSearch = signal<QuickSearchWiring | undefined>(undefined)
  readonly #finds = signal<ReadonlyMap<PaneId, PaneFind>>(new Map())
  #pageForms: { readonly unsaved: boolean; dispose(): void } | undefined
  #newThread: NewThread | undefined
  #quickSearchLoad: Promise<QuickSearchWiring | undefined> | undefined
  /** What is typed while Quick Search loads for a Mod+K. */
  #quickSearchTyping: HeldTyping | undefined
  #sidebar: HTMLElement | null = null
  /** Focus was last in a composer: the user was typing a message. */
  #wasInComposer = false
  #disposed = false

  constructor(options: ShellModelOptions) {
    this.#options = options
    this.session = options.session
    const storage = options.runtime.storage
    const key = layoutStorageKey(options.session.userId)
    let stored: string | null = null
    try {
      stored = storage?.getItem(key) ?? null
    } catch {
      stored = null
    }
    const initial = readLayout(stored)
    this.split = new SplitViewController({
      panes: [sidebarPaneSpec, { id: MAIN_PANE, flex: true, minSize: 320 }],
      ...(initial ? { initial } : {}),
      onChange: (state) => {
        try {
          storage?.setItem(key, JSON.stringify({ v: layoutVersion, split: state } satisfies StoredLayout))
        } catch {
          // Losing a layout is better than failing a resize.
        }
      },
    })
    const splitCollapsed = this.split.isCollapsed(SIDEBAR_PANE)
    this.narrowShowsList = computed(() => this.session.workspace.focusedDestination.get().kind === "empty")
    this.sidebarOnly = computed(() => {
      const shown = this.session.workspace.focusedDestination.get()
      return this.narrow.get() && (shown.kind === "empty" || (shown.kind === "settings" && shown.page === undefined))
    })
    // One column below `NARROW_WIDTH`: the list or the chat. "Collapsed" then means the chat is showing.
    this.sidebarCollapsed = computed(() => (this.narrow.get() ? !this.narrowShowsList.get() : splitCollapsed.get()))
    this.#backTarget = computed(() => {
      const { entries, index } = this.session.workspace.focusedPane.get()
      const shown = shownChat(entries[index]?.destination)
      return entries.slice(0, index).findLast(({ destination }) => shown === undefined || shownChat(destination) !== shown)
    })
    this.backShowsList = computed(
      () => (this.#backTarget.get()?.destination.kind ?? (this.session.workspace.canClosePane.get() ? undefined : "empty")) === "empty",
    )
    // In the corner of the message list above the composer (each chat pane attaches `toasts.container`).
    this.toasts = options.toasts ?? new ToastQueue({ label: "Notifications", offset: TOAST_OFFSET })
    this.quickSearch = { get: () => this.#quickSearch.get(), peek: () => this.#quickSearch.peek() }
    this.surface = computed(() => statusSurface(this.session.status.get(), this.session.coreResource.get()))
    this.settingsOpen = computed(() => this.session.workspace.focusedDestination.get().kind === "settings")
    const { sidebar, coreResource } = this.session
    this.sidebarReady = computed(() => sidebar.ready.get() && (!coreResource.get()?.firstLoad || sidebar.items.get().length > 0))
    this.sidebarFailed = computed(() => coreResource.get()?.firstLoad === "failed")
    this.emoji = createSessionEmoji(options.session.userId, storage)
    this.emojiEngine = this.emoji.services.loader.engine
    this.folderEditor = new FolderEditor(options.session, this.emoji.services)
    this.mentionPeople = new MentionPeople(options.session)
    this.composeActivity = createComposeActivityIndex({ client: options.session.client })
    this.typingFor = (item) => this.composeActivity.forChat(item.chatId)
    const doc = options.document
    this.messageActions = new MessageActions({
      session: this.session,
      copyText: (text, html) => options.copyText?.(text, html),
      openExternal: (url) => options.openExternal?.(url),
      toast: (input) => void this.toasts.show({ duration: 4000, ...input }),
      ...(options.origin !== undefined ? { origin: options.origin } : {}),
      open: (destination, intent) => {
        // A phone shows one pane.
        const beside = destination.kind === "thread" && !this.narrow.peek() && options.threadsInSidePane?.()
        this.session.workspace.open(destination, { intent: intent ?? (beside ? "otherPane" : "here") })
      },
      renameThread: (chatId) => {
        this.renaming.set(chatId)
        openThreadEdit(this.session.workspace, chatId)
      },
      editFolder: (folder, emoji) => this.folderEditor.edit(folder, emoji),
      ...(doc
        ? {
            isTextSelected: () => {
              const selection = doc.getSelection()
              return !!selection && !selection.isCollapsed && selection.toString().length > 0
            },
            rowRect: (rowId: Parameters<typeof messageRowRect>[1]) => messageRowRect(doc, rowId),
            saveMedia: ({ rowId, row }: MessageTarget) => {
              const { media } = row
              if (media) void this.downloads.start(rowId, media)
            },
            copyImage: (target: MessageTarget) => {
              if (target.messageId === undefined) return
              const where = { chatId: target.chatId, messageId: target.messageId }
              // Written at once with the PNG promised (Safari needs the write inside the click).
              const png = messageFileBlob(this.session.client, where).then((blob) => toPngBlob(blob))
              const view = doc.defaultView
              const env = { clipboard: view?.navigator.clipboard, ClipboardItem: view?.ClipboardItem } as ClipboardImageEnv
              void writeClipboardImage(env, png).then((copied) =>
                this.toasts.show({
                  duration: 3000,
                  ...(copied ? { title: "Image copied" } : { title: "Couldn't copy the image", tone: "error" as const }),
                }),
              )
            },
            selectedTextIn: (rowId: Parameters<typeof messageRowRect>[1]) => {
              const row = doc.querySelector<HTMLElement>(`[data-message-row="${CSS.escape(rowId)}"]`)
              const text = chatSelectionText(doc, row)
              if (!row || !text) return undefined
              const content = selectedContent(row)
              return { text: text.trim(), clip: content ? toClip(content) : { text, html: "" } }
            },
          }
        : {}),
    })

    this.findTarget = computed(() => this.#finds.get().get(this.session.workspace.focusedPaneId.get())?.find)
    this.attachments = new SessionAttachments({ client: options.session.client, userId: options.session.userId })
    this.mediaSources = createCoreMediaSources({ client: options.session.client })
    this.downloads = new FileDownloads({
      client: options.session.client,
      target: (rowId) => {
        const target = this.session.actions.target(rowId)
        return target?.messageId !== undefined ? { chatId: target.chatId, messageId: target.messageId } : undefined
      },
      toast: (input) => void this.toasts.show({ duration: 4000, ...input }),
    })
    this.forms = new FormAnswers(formGone(options.session))
    this.playback = new VoicePlayback({ storage })
    this.nowPlaying = new NowPlaying({
      playback: this.playback,
      session: this.session,
      save: (rowId, media, where) => void this.downloads.start(rowId, media, where),
      sound: (media, where) => {
        const file = media.kind === "voice" ? media.voice : media.kind === "document" ? media.document : undefined
        return file && this.mediaSources.voice(file, { ...where, attachmentId: undefined, clientKey: undefined, state: "sent" })
      },
    })
    const viewerChunk = options.mediaViewerChunk
    this.mediaViewer = viewerChunk
      ? new MediaViewerHost(viewerChunk, options.keyboard, {
          actionsFor: (rowId) => messageRowActions(this.session.actions, rowId),
          showInChat: (rowId) => {
            const target = this.session.actions.target(rowId)
            const messageId = target?.messageId
            return target && messageId !== undefined
              ? () => void this.session.workspace.open({ kind: "message", chatId: target.chatId, messageId })
              : undefined
          },
          forward: (rowId) => {
            const target = this.session.actions.target(rowId)
            if (target) this.messageActions.startForward([target])
          },
        })
      : undefined

    const mediaSession = options.document?.defaultView?.navigator?.mediaSession
    if (mediaSession) {
      // While the viewer is open the keys are its video's, which the browser sees to by itself.
      const item = computed(() => (this.mediaViewer?.viewer.get() ? undefined : this.nowPlaying.item.get()))
      this.#detach.push(followMediaSession(this.nowPlaying, item, mediaSession))
    }

    this.#detach.push(
      // Signing out, or the data cannot be used: what plays has no controls there.
      effect(() => {
        if (this.surface.get().kind === "screen") untracked(() => this.playback.stop())
      }),
      this.messageActions.attach(),
      registerFindCommands(options.session.registry, {
        target: this.findTarget,
        // Seed from a selection inside the focused pane's message list only (never the composer's).
        readSelection: () => {
          const pane = this.#finds.peek().get(this.session.workspace.focusedPaneId.peek())
          return doc && pane ? chatSelectionText(doc, pane.timeline()) : undefined
        },
      }),
      options.session.attachView({
        focusRegion: (region) => this.focusRegion(region),
        openQuickSearch: () => this.openQuickSearch(),
        toggleSidebar: () => this.toggleSidebar(),
        startThread: (spaceId) => {
          if (this.narrow.peek() || this.session.workspace.focusedDestination.peek().kind !== "empty") return false
          this.newThread.openFor(spaceId)
          return this.focusComposer()
        },
        // Already open: it stays at its page, as the Mac's window does.
        openSettings: () => {
          if (!this.settingsOpen.peek()) this.session.workspace.open({ kind: "settings" })
        },
      }),
      ...(options.document
        ? [listenTypeAnywhere(options.document, () => (this.activeComposer() as ComposerModel | undefined) ?? null)]
        : []),
      options.session.workspace.subscribe(() => {
        const destination = options.session.workspace.focusedDestination.peek()
        this.#clearSettingsBehind()
        this.#leaveListAddress(destination)
        // Another page was opened before that chat came.
        const searching = this.#searching
        if (searching && destinationChatId(options.session.workspace.destination(searching.paneId) ?? destination) !== searching.chatId) this.#searching = undefined
        // Gone before the title field came: opening that chat info later is not a rename.
        if (destination.kind !== "chatInfo" || destination.chatId !== this.renaming.peek()) this.renaming.set(undefined)
      }),
      options.session.registry.register(
        closePageCommand({
          enabled: computed(() => isPage(options.session.workspace.focusedDestination.get())),
          leavesField: (field) => this.#escapeLeavesField(field),
          run: () => this.#escapePage(),
        }),
      ),
      ...(doc ? [this.#watchComposerFocus(doc)] : []),
      ...(doc?.defaultView?.matchMedia ? [this.#watchWidth(doc.defaultView)] : []),
      ...(doc?.defaultView ? [watchKeyboard(doc.defaultView)] : []),
      options.runtime.attachShell({
        focusRegion: (region) => this.focusRegion(region),
        typeToFocus: () => {
          this.focusComposer()
        },
        restoreFocus: (byPointer) => this.restoreFocus(byPointer),
        openAddress: (destination) => this.#openAddress(destination),
        unsaved: () =>
          (this.#newThread?.unsaved ?? false) ||
          (this.#pageForms?.unsaved ?? false) ||
          this.attachments.unsaved ||
          this.forms.unsaved ||
          [...this.#heldPages.values()].some((held) => held()),
      }),
    )
    this.#clearSettingsBehind()
    // The address the app was opened at.
    this.#leaveListAddress(this.session.workspace.focusedDestination.peek())
    // After a reload the list is there already.
    const shown = this.session.workspace.currentEntry()
    if (shown && this.narrow.peek() && !this.narrowShowsList.peek() && !this.session.browserHasEarlier) this.#putListBeneath([shown])
  }

  /**
   * An address that names no page but a list of the sidebar (`/chats`, `/archived`), a search (`/search?q=`) or
   * signing in, which is done: go to what it names, with nothing opened in the pane.
   */
  #leaveListAddress(destination: Destination): void {
    const next = this.#pageOf(destination)
    if (next !== destination) this.session.workspace.replace(next)
  }

  /** The page an address is for. A list or a search opens instead, and nothing is its page. */
  #pageOf(destination: Destination): Destination {
    if (destination.kind === "allChats") this.session.sidebar.setMode("all")
    else if (destination.kind === "archived") this.session.sidebar.setMode("archived")
    else if (destination.kind === "search") this.openQuickSearch(destination.query)
    else if (destination.kind === "signIn") return destination.next ?? { kind: "empty" }
    else return destination
    return { kind: "empty" }
  }

  /** An address opened in this window from outside. One that is no page leaves the pane as it is. */
  #openAddress(destination: Destination): void {
    // They would cover what was opened.
    this.mediaViewer?.close()
    if (destination.kind !== "search") this.#quickSearch.peek()?.close()
    const page = this.#pageOf(destination)
    if (page.kind !== "empty") this.session.workspace.open(page)
    else if ((destination.kind === "allChats" || destination.kind === "archived") && this.narrow.peek()) this.#showList()
  }

  #watchComposerFocus(doc: Document): () => void {
    const onFocusIn = (event: FocusEvent) => {
      this.#wasInComposer = regionOf(event.target) === "composer"
    }
    doc.addEventListener("focusin", onFocusIn)
    return () => doc.removeEventListener("focusin", onFocusIn)
  }

  readonly #heldPages = new Map<PaneId, () => boolean>()

  /** While `unsaved` returns true, Escape leaves the pane's page alone, wherever the focus is, and the tab does not reload by itself. */
  holdPage(paneId: PaneId, unsaved: () => boolean): Dispose {
    this.#heldPages.set(paneId, unsaved)
    return () => {
      if (this.#heldPages.get(paneId) === unsaved) this.#heldPages.delete(paneId)
    }
  }

  /** Escape on the focused pane's page. */
  #escapePage(): void {
    if (this.#heldPages.get(this.session.workspace.focusedPaneId.peek())?.()) return
    // A dialog that does not close with Escape still covers the page.
    if (this.#options.document?.querySelector("dialog[open]")) return
    this.leavePage()
  }

  /**
   * A field with text typed in it, or in another of its form, keeps Escape (it may clear or cancel), except on a page
   * that keeps its form; a search field with text always does.
   */
  #escapeLeavesField(field: unknown): boolean {
    const empty = isEmptyField(field)
    const { type, value, defaultValue, form } = (field ?? {}) as Partial<HTMLInputElement>
    if (type === "search" && !empty) return false
    if (keptFormKinds.has(this.session.workspace.focusedDestination.peek().kind) || form?.hasAttribute(KEPT_FORM_ATTRIBUTE)) return true
    // Empty, or the text it came with, such as a thread's title: nothing would be lost.
    return (empty || (typeof value === "string" && value === defaultValue)) && !typedIn(form)
  }

  /** Leave a pane's page: back to what the pane showed before it, or the empty view when it showed nothing. */
  leavePage(paneId: PaneId = this.session.workspace.focusedPaneId.peek()): void {
    const { workspace, registry } = this.session
    workspace.focus(paneId)
    if (this.settingsOpen.peek()) this.#leaveSettings(paneId)
    // The Back command keeps the browser's history in step.
    else if (!registry.run(navigationCommandIds.back)) workspace.replace({ kind: "empty" }, paneId)
    // A chat takes typing at once, as when it is opened.
    if (paneViewKind(workspace.focusedDestination.peek()) === "chat") this.focusComposerWhenReady()
  }

  /** As a whole, however many of its pages were opened. */
  #leaveSettings(paneId: PaneId): void {
    const { workspace } = this.session
    const before = this.#beforeSettings(paneId)
    if (before) this.session.backTo(before.id)
    else if (!workspace.closePane(paneId)) workspace.replace({ kind: "empty" }, paneId)
  }

  /** What the pane showed before Settings. */
  #beforeSettings(paneId: PaneId): HistoryEntry | undefined {
    const pane = this.session.workspace.pane(paneId)
    return pane?.entries.slice(0, pane.index).findLast((entry) => entry.destination.kind !== "settings")
  }

  /** Settings is never beside a chat: a pane the focus left there goes back to what it showed before. */
  #clearSettingsBehind(): void {
    const { workspace } = this.session
    for (const { id } of workspace.panes.peek()) {
      if (id === workspace.focusedPaneId.peek() || workspace.destination(id)?.kind !== "settings") continue
      const before = this.#beforeSettings(id)
      if (before) workspace.goToEntry(id, before.id)
      else workspace.closePane(id)
    }
  }

  #watchWidth(view: Window): () => void {
    const query = view.matchMedia(`(max-width: ${NARROW_WIDTH}px)`)
    const update = () => {
      if (query.matches && !this.narrowShowsList.peek()) {
        const chain = this.#shownChain()
        // A pane starts empty, which is no place for Back when the address was a chat's.
        if (this.#entryBefore(chain[0]!)?.destination.kind !== "empty" || !this.session.browserHasEarlier) this.#putListBeneath(chain)
      }
      this.narrow.set(query.matches)
    }
    this.narrow.set(query.matches)
    query.addEventListener("change", update)
    return () => query.removeEventListener("change", update)
  }

  /** What the focused pane shows, after the chat it was opened from, if it was: a chat's thread or Chat Info, a page. */
  #shownChain(): readonly HistoryEntry[] {
    const { entries, index } = this.session.workspace.focusedPane.peek()
    let first = index
    while (first > 0 && openedFrom(entries[first]!.destination, entries[first - 1]!.destination)) first--
    return entries.slice(first, index + 1)
  }

  /** On a phone the list is a place of its own, and a chat is opened from it: Back goes there, however the chat was reached. */
  #putListBeneath(chain: readonly HistoryEntry[]): void {
    const { workspace } = this.session
    const pane = workspace.focusedPane.peek()
    const before = this.#entryBefore(chain[0]!)
    batch(() => {
      if (before?.destination.kind === "empty") workspace.goToEntry(pane.id, before.id)
      else workspace.replace(emptyDestination)
      for (const { destination } of chain) workspace.open(destination)
    })
  }

  #entryBefore(entry: HistoryEntry): HistoryEntry | undefined {
    const { entries } = this.session.workspace.focusedPane.peek()
    return entries[entries.indexOf(entry) - 1]
  }

  /** On a phone: to the list, over what was opened since. */
  #showList(): void {
    const { workspace } = this.session
    const pane = workspace.focusedPane.peek()
    if (this.narrowShowsList.peek()) return
    const list = pane.entries.slice(0, pane.index).findLast((entry) => entry.destination.kind === "empty")
    if (list) this.session.backTo(list.id)
    else workspace.replace(emptyDestination)
  }

  /** Where a phone's arrow goes: what the pane showed before, as Back does, but not another place in the same chat. */
  readonly #backTarget: ReadSignal<HistoryEntry | undefined>
  /** The phone's arrow leads to the list. */
  readonly backShowsList: ReadSignal<boolean>

  /** Ref callback for the sidebar column. */
  readonly sidebarElement = (element: HTMLElement): (() => void) => {
    this.#sidebar = element
    return () => {
      if (this.#sidebar === element) this.#sidebar = null
    }
  }

  /** A pane's composer registers itself while mounted. */
  registerComposer(paneId: PaneId, composer: ShellComposer): () => void {
    this.#composers.set(paneId, composer)
    const destination = this.session.workspace.destination(paneId)
    const chatId = destination && destinationChatId(destination)
    if (chatId !== undefined) this.#composerChats.set(composer, chatId)
    if (this.#pendingComposerFocus !== undefined && paneId === this.session.workspace.focusedPaneId.peek()) {
      this.#pendingComposerFocus = undefined
      queueMicrotask(() => {
        if (this.#composers.get(paneId) === composer) composer.focus()
      })
    }
    return () => {
      if (this.#composers.get(paneId) === composer) this.#composers.delete(paneId)
    }
  }

  /** Put text in a pane's composer at the caret, without sending, and focus it. False without one. */
  composeInPane(paneId: PaneId, text: string): boolean {
    const composer = this.#composers.get(paneId)
    if (!composer?.composer) return false
    composer.composer.insertText(text)
    composer.focus()
    return true
  }

  /** Chats to forward to: Quick Search's local list once its code is here (it is warmed after the first paint). */
  get forwardChats(): ReadSignal<readonly ChatCandidate[] | undefined> {
    this.#forwardChats ??= computed(() => this.#quickSearch.get()?.local.chats.get())
    return this.#forwardChats
  }

  #forwardChats: ReadSignal<readonly ChatCandidate[] | undefined> | undefined

  /** The focused pane's composer, if it has one. */
  activeComposer(): ShellComposer | undefined {
    return this.#composers.get(this.session.workspace.focusedPaneId.peek())
  }

  /** Search in Chat Info: back to the chat, its find bar open. */
  searchInChat(paneId: PaneId, chatId: ChatID): void {
    const { workspace, registry } = this.session
    workspace.focus(paneId)
    this.#searching = { paneId, chatId }
    // The Back command keeps the browser's history in step.
    if (untracked(() => cameFromChat(workspace, paneId, chatId))) registry.run(navigationCommandIds.back)
    else workspace.openInPane(paneId, { kind: "chat", chatId })
  }

  /** The chat whose find bar opens once it is here. */
  #searching: { readonly paneId: PaneId; readonly chatId: ChatID } | undefined

  /** A pane's find in chat, while the pane shows that chat. */
  registerFind(paneId: PaneId, find: ChatFind, timeline: () => Element | null): Dispose {
    const entry: PaneFind = { find, timeline }
    this.#finds.set(new Map(this.#finds.peek()).set(paneId, entry))
    if (this.#searching?.paneId === paneId && this.#searching.chatId === find.chatId) {
      this.#searching = undefined
      // Once the pane is in the document: opening the bar moves the focus to its field.
      queueMicrotask(() => {
        if (this.#finds.peek().get(paneId) === entry) find.open()
      })
    }
    return () => {
      if (this.#finds.peek().get(paneId) !== entry) return
      const next = new Map(this.#finds.peek())
      next.delete(paneId)
      this.#finds.set(next)
    }
  }

  /**
   * The forms of Create a Space and Settings (`PageForms`, from the account
   * panes' chunk), made when one first opens: they outlive their panes, and
   * end with the session.
   */
  pageForms<T extends { readonly unsaved: boolean; dispose(): void }>(create: () => T): T {
    return (this.#pageForms ??= create()) as T
  }

  /**
   * The thread being written on the start page and New Thread, there from the first frame with what it
   * was left with. The session's: made untracked, as a pane asks for it and its effects must not end with that pane.
   */
  get newThread(): NewThread {
    return (this.#newThread ??= untracked(() => {
      const { keptComposers: kept, unsavedWork } = this.#options.runtime
      return new NewThread(this.session, {
        attachments: this.attachments,
        mentions: this.mentionPeople,
        keeping: kept &&
          unsavedWork && {
            read: () => kept.readNewThread(),
            write: (state) => kept.writeNewThread(state),
            readPublic: () => kept.readNewThreadPublic(),
            writePublic: (on) => kept.writeNewThreadPublic(on),
            readSilent: () => kept.readNewThreadSilent(),
            writeSilent: (on) => kept.writeNewThreadSilent(on),
            onFlush: (flush) => unsavedWork.onFlush(flush),
          },
      })
    }))
  }

  /** A pane's message list registers how to focus it while mounted. */
  registerTimeline(paneId: PaneId, focus: FocusTarget): () => void {
    this.#timelines.set(paneId, focus)
    return () => {
      if (this.#timelines.get(paneId) === focus) this.#timelines.delete(paneId)
    }
  }

  /** A pane registers how to focus the pane itself while mounted. */
  registerPane(paneId: PaneId, focus: FocusTarget): () => void {
    this.#paneFrames.set(paneId, focus)
    return () => {
      if (this.#paneFrames.get(paneId) === focus) this.#paneFrames.delete(paneId)
    }
  }

  focusRegion(region: FocusRegion): void {
    if (region === "sidebar") this.focusSidebar()
    else this.focusComposer()
  }

  #pendingComposerFocus: ReturnType<typeof setTimeout> | undefined

  /**
   * Focus the composer of the chat that is opening in the focused pane, once
   * it mounts, or at once when the pane already shows that chat: a chat
   * opened with the pointer (a sidebar row, a search hit) takes typing at
   * once, as on the Mac. A keyboard open keeps focus where it is, so arrows
   * keep moving through the list.
   */
  focusComposerWhenReady(): void {
    // On a phone the keyboard would cover the chat that just opened.
    if (this.narrow.peek()) return
    if (this.#pendingComposerFocus !== undefined) clearTimeout(this.#pendingComposerFocus)
    const doc = this.#options.document
    const before = doc?.activeElement ?? null
    const pending = setTimeout(() => {
      // No composer came: focus the one the pane has, unless the user put
      // focus somewhere else meanwhile.
      if (this.#pendingComposerFocus === undefined) return
      this.#pendingComposerFocus = undefined
      const now = doc?.activeElement ?? null
      if (now !== before && now !== doc?.body) return
      this.focusComposer()
    }, 1_000)
    this.#pendingComposerFocus = pending
    // The pane kept its composer (the same chat). In a microtask, as for one that mounts: the click's handler has
    // finished with focus by then, and the sidebar's press prevents the browser's own focus change.
    queueMicrotask(() => {
      if (this.#disposed || this.#pendingComposerFocus !== pending) return
      const composer = this.activeComposer()
      // The start page's composer is of no chat, as the page shows none.
      if (!composer || this.#composerChats.get(composer) !== destinationChatId(this.session.workspace.focusedDestination.peek())) return
      clearTimeout(pending)
      this.#pendingComposerFocus = undefined
      composer.focus()
    })
  }

  /** The sidebar opened a chat: after a click its composer takes typing, in this pane or one beside it. */
  openedFromSidebar(event: Pick<SidebarOpenEvent, "intent" | "via">): void {
    if (event.via !== "pointer" || !opensInWindow(event.intent)) return
    this.focusComposerWhenReady()
  }

  /** Focus the focused pane's composer. False when that pane has none. */
  focusComposer(): boolean {
    return this.activeComposer()?.focus() ?? false
  }

  /** Focus the sidebar's selected row (or the list), showing it first if it is collapsed or, on a phone, behind the chat. */
  focusSidebar(): boolean {
    // Settings has its own list of pages there.
    if (this.settingsOpen.peek()) return this.#paneFrames.get(this.session.workspace.focusedPaneId.peek())?.() ?? false
    if (this.sidebarCollapsed.peek()) {
      // The narrow layout has its own switch: the wide layout's saved collapse stays as it is.
      if (this.narrow.peek()) this.#showList()
      else this.split.setCollapsed(SIDEBAR_PANE, false)
      const nextFrame = this.#options.nextFrame ?? ((fn: () => void) => void Promise.resolve().then(fn))
      nextFrame(() => this.#focusSidebarNow())
      return true
    }
    return this.#focusSidebarNow()
  }

  /** True below `NARROW_WIDTH` (a phone): one column, the list or the chat. */
  readonly narrow = signal(false)
  /** In the narrow layout: the list shows, as nothing is open (else the chat). */
  readonly narrowShowsList: ReadSignal<boolean>
  /** In the narrow layout: a list in the sidebar's color fills the window, the chats' or that of Settings' pages. */
  readonly sidebarOnly: ReadSignal<boolean>
  /** The thread being renamed: its title field, in chat info, takes focus and clears this. */
  readonly renaming = signal<ChatID | undefined>(undefined)

  toggleSidebar(): void {
    // Nothing would be seen to change.
    if (this.settingsOpen.peek()) return
    if (this.narrow.peek()) {
      // With nothing open there is no chat to show instead of the list.
      if (this.narrowShowsList.peek()) return
      const target = this.#backTarget.peek()
      if (target) this.session.backTo(target.id)
      else if (!this.session.workspace.closePane()) this.session.workspace.replace(emptyDestination)
      return
    }
    const willCollapse = !this.sidebarCollapsed.peek()
    const sidebar = this.#sidebar
    const hadFocus = !!sidebar && !!sidebar.ownerDocument.activeElement && sidebar.contains(sidebar.ownerDocument.activeElement)
    this.split.toggleCollapsed(SIDEBAR_PANE)
    // Focus must not stay in a hidden sidebar.
    if (willCollapse && hadFocus && !this.focusComposer()) this.#timelines.get(this.session.workspace.focusedPaneId.peek())?.()
  }

  /**
   * Load and wire Quick Search (once; again after a failure). Resolves to the
   * wiring, or undefined without a loader, after a failure or once disposed.
   */
  loadQuickSearch(): Promise<QuickSearchWiring | undefined> {
    const load = this.#options.quickSearch
    if (!load || this.#disposed) return Promise.resolve(undefined)
    this.#quickSearchLoad ??= load().then(
      (wire) => {
        if (this.#disposed) return undefined
        const wiring = this.#quickSearch.peek() ?? wire(this.session)
        this.#quickSearch.set(wiring)
        return wiring
      },
      () => {
        this.#quickSearchLoad = undefined
        return undefined
      },
    )
    return this.#quickSearchLoad
  }

  /**
   * Open Quick Search. Before its code has loaded (the first Mod+K within
   * moments of start), it loads, the palette mounts, and it opens on the
   * next frame with what was typed since; without a loader, or when loading
   * fails, a toast says so instead of doing nothing. `query` is searched at once.
   */
  openQuickSearch(query = ""): void {
    // Already on its way.
    if (this.#quickSearchTyping) return
    const wiring = this.#quickSearch.peek()
    if (wiring) {
      wiring.open()
      if (query) wiring.model.setQuery(query)
      return
    }
    if (!this.#options.quickSearch) {
      this.toasts.show({ id: "quick-search", title: "Quick search isn't available yet", tone: "neutral", duration: 3000 })
      return
    }
    // Focus is still in the composer until the palette is there: keep the search out of the message being written.
    let cancelled = false
    const settled = () => (this.#quickSearchTyping = undefined)
    const view = this.#options.document?.defaultView
    const cancel = () => {
      cancelled = true
      settled()
    }
    const held = view ? holdTyping(view, cancel) : undefined
    this.#quickSearchTyping = held
    void this.loadQuickSearch().then((loaded) => {
      if (this.#disposed || cancelled) return
      if (!loaded) {
        held?.release()
        settled()
        this.toasts.show({ id: "quick-search", title: "Quick search couldn't load", tone: "neutral", duration: 3000 })
        return
      }
      // The palette mounts in the commit this load caused; open once it is there.
      const nextFrame = this.#options.nextFrame ?? ((fn: () => void) => void Promise.resolve().then(fn))
      nextFrame(() => {
        if (this.#disposed || cancelled) return
        settled()
        const typed = query + (held?.release() ?? "")
        loaded.open()
        if (typed) loaded.model.setQuery(typed)
      })
    })
  }

  /**
   * Focus fell to the page after its element went away: composer, else message
   * list, else the pane (Settings, say), else, with nothing open, the sidebar
   * (the empty pane while that is hidden).
   * On a phone the composer only when the user was typing in it: focusing it
   * opens the keyboard over the chat. After a press (`byPointer`) a row of the
   * sidebar shows no focus ring; the others have none.
   */
  restoreFocus(byPointer?: boolean): void {
    if ((!this.narrow.peek() || this.#wasInComposer) && this.focusComposer()) return
    const { focusedPaneId, focusedDestination } = this.session.workspace
    const paneId = focusedPaneId.peek()
    if (this.#timelines.get(paneId)?.()) return
    const listShows = !this.sidebarCollapsed.peek()
    if ((focusedDestination.peek().kind !== "empty" || !listShows) && this.#paneFrames.get(paneId)?.()) return
    if (listShows) this.#focusSidebarNow(byPointer)
  }

  dispose(): void {
    if (this.#disposed) return
    this.#disposed = true
    for (const detach of this.#detach.splice(0)) detach()
    this.#quickSearchTyping?.release()
    this.#quickSearch.peek()?.dispose()
    this.#quickSearch.set(undefined)
    this.messageActions.dispose()
    this.composeActivity.dispose()
    this.folderEditor.dispose()
    this.mentionPeople.dispose()
    this.mediaViewer?.dispose()
    this.nowPlaying.dispose()
    this.playback.dispose()
    this.attachments.dispose()
    this.downloads.dispose()
    this.forms.dispose()
    this.mediaSources.dispose()
    this.#pageForms?.dispose()
    this.#pageForms = undefined
    this.#newThread?.dispose()
    this.#newThread = undefined
    this.#finds.set(new Map())
    this.toasts.dispose()
    this.#composers.clear()
    this.#timelines.clear()
    this.#paneFrames.clear()
  }

  #focusSidebarNow(quiet?: boolean): boolean {
    if (this.sidebarHandle.focus(quiet)) return true
    const sidebar = this.#sidebar
    if (!sidebar) return false
    const target =
      sidebar.querySelector<HTMLElement>('[aria-selected="true"]') ??
      sidebar.querySelector<HTMLElement>("[data-sidebar-list]") ??
      sidebar
    return focusWithoutScroll(target)
  }
}
