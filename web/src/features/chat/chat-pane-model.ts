/**
 * The chat pane's model: which chat a pane shows, and the wiring between its
 * `ChatModel` (from the session's resident cache) and the timeline
 * controller (`@inline/timeline`). Framework-free; `ChatPane.tsx` creates
 * one per pane with `createModel` and calls `show(destination)` as the pane's
 * destination changes.
 *
 * - Showing another chat reuses the pane: the old chat's controller saves
 *   its reading place (`leave`) and is disposed, its lease is released (the
 *   cache keeps it resident), and the new chat's model comes from the cache.
 *   A resident chat already has its rows, so the controller is opened with
 *   them in the same task and the next frame paints them.
 * - Showing a message in the chat already shown jumps to it, and so does
 *   opening the message the pane already shows (`jumpOnReopen`): the
 *   destination does not change then, so `follow` alone would not see it.
 * - A reply thread opens before the server has made it. When it turns out to
 *   be another one, or none, the pane leaves it by itself (`followReplaced`).
 * - Rows become timeline items through `timelineItems`, with the unread
 *   line fixed for the visit; read state and paging go back to the model.
 * - Incoming rows reach the timeline in the same task as the store change:
 *   the store client applies a patch batch at the start of a frame, the
 *   chat model's signals change inside that batch, the effect below runs
 *   when the batch ends and calls `setItems`, the controller publishes
 *   `rendered` synchronously, and the view updates in the microtask Solid
 *   queues. Nothing here waits for another frame, a timer or a microtask.
 *   `onStage` marks each hand-off (`ChatPaneStage`).
 */

import { rowKeyOf, type AgentWorkResource, type MessageRow, type RowKey, type UnseenDraft, type UserRow, type WindowAnchor } from "@inline/core-protocol"
import type { ChatID, MessageID } from "@inline/ids"
import { computed, effect, scope, signal, untracked, type Dispose, type ReadSignal } from "@inline/reactive"
import {
  createTimelineController,
  timelineItems,
  type Clock as TimelineClock,
  type FrameSource,
  type OpenTarget,
  type SavedPlace,
  type TimelineController,
  type TimelineItem,
  type TimelineWindow,
} from "@inline/timeline"
import { emptyDestination, sameDestination, type Destination, type PaneId, type Workspace } from "@inline/view"
import {
  agentWaitsFor,
  chatSubtitle,
  type AccountSession,
  type ChatHeader,
  type ChatLease,
  type ChatModel,
  type ChatSubtitle,
  type ChatWindowState,
  type ComposerSendOutcome,
  type ComposerSendRequest,
  type DisplayedConnection,
} from "@inline/view/features"
import type { ComposeStatus } from "../typing/presentation"
import { createChatTyping, type ChatTypingModel } from "../typing/typing-model"

/** The pane destinations that show a chat, reduced to what the pane needs. */
export type ChatPaneTarget = {
  readonly chatId: ChatID
  /** Open centered on this message (a link, a search hit). */
  readonly messageId?: MessageID
  readonly destination: Destination
}

export const chatPaneTarget = (destination: Destination): ChatPaneTarget | undefined => {
  switch (destination.kind) {
    case "chat":
      return { chatId: destination.chatId, destination }
    case "message":
      return { chatId: destination.chatId, messageId: destination.messageId, destination }
    case "thread":
      return { chatId: destination.threadId, destination }
    default:
      return undefined
  }
}

/** A pane's current destination as a signal (empty once the pane is gone). */
export const paneDestination = (workspace: Pick<Workspace, "panes">, paneId: PaneId): ReadSignal<Destination> =>
  computed(
    () => {
      const pane = workspace.panes.get().find((candidate) => candidate.id === paneId)
      return pane?.entries[pane.index]?.destination ?? emptyDestination
    },
    { equals: sameDestination },
  )

/** What the pane needs from the session. `AccountSession` fits. */
export type ChatPaneSession = Pick<AccountSession, "openChat" | "userId" | "connection" | "client" | "drafts"> & {
  readonly workspace: Pick<Workspace, "viewState">
}

/**
 * Hand-offs of rows from the store to the screen, for performance marks
 * (`inline.timeline.<stage>`): `rows` the pane read the chat model's rows
 * after a store change; `setItems` the controller has the items and has
 * published what to render; `commit` the view has committed them (a
 * microtask after `setItems`, queued after the view framework's own).
 */
export type ChatPaneStage = "rows" | "setItems" | "commit"

/** How an open chat got its first rows, for the performance lab (`__inlineApp.openChat.source`). */
export type OpenChatSource = "memory" | "sqlite" | "network"

/** Optional observers: boot marks and unsaved-work tracking. */
export type ChatPaneHooks = {
  /** A stage of rows reaching the screen after the chat was opened (incoming, sent, edited rows). */
  readonly onStage?: (stage: ChatPaneStage, chatId: ChatID) => void
  /** The first rows of a chat are rendered (after a switch, or at boot). */
  readonly onRowsShown?: () => void
  /** A switch to another chat started. */
  readonly onSwitch?: () => void
  /** The pane shows another chat (undefined: none, or the pane closed). */
  readonly onChat?: (chat: OpenChat | undefined) => void
  /** The pane leaves a reply thread that is no more, for this chat (`followReplaced`). */
  readonly onReplaced?: (from: ChatID, to: ChatID) => void
  /** The message of a link, a quote or a pin is gone. */
  readonly onMessageGone?: () => void
}

export type ChatPaneOptions = {
  readonly session: ChatPaneSession
  /** The connection state to show in the header, while nothing else on screen shows it. Default the session's. */
  readonly connection?: ReadSignal<DisplayedConnection | undefined>
  /** IANA time zone for day separators. */
  readonly timeZone: string
  readonly clock: TimelineClock
  readonly frames: FrameSource
  readonly hooks?: ChatPaneHooks
  /** The entry of the pane's history on screen (`Workspace.currentEntry`): each navigation has its own. */
  readonly entry?: () => object | undefined
}

/**
 * The history entries whose message was gone to. A pane is built again when the window's width changes, and when the
 * reader comes back from another chat: it goes to the place they were reading then, not to the message once more.
 */
const landed = new WeakSet<object>()

/** What is kept per chat in the workspace's view-state bag. */
type ChatViewState = { readonly place?: SavedPlace }

const isSavedPlace = (value: unknown): value is SavedPlace =>
  typeof value === "object" &&
  value !== null &&
  typeof (value as SavedPlace).messageId === "string" &&
  typeof (value as SavedPlace).offset === "number"

const sameSubtitle = (a: ChatSubtitle, b: ChatSubtitle): boolean => {
  if (a.kind !== b.kind) return false
  if (a.kind === "connection") return a.state === (b as typeof a).state
  if (a.kind === "typing") return a.text === (b as typeof a).text
  if (a.kind === "waiting") return a.text === (b as typeof a).text && a.messageId === (b as typeof a).messageId
  return true
}

const toTimelineWindow = (window: ChatWindowState): TimelineWindow => ({
  hasOlder: window.hasOlder,
  hasNewer: window.hasNewer,
  atLatest: window.atLatest,
  loading: window.loading,
  ...(window.certifiedThrough !== undefined ? { contiguousThrough: window.certifiedThrough } : {}),
  ...(window.failed ? { failed: true } : {}),
  ...(window.failedEdge ? { failedEdge: window.failedEdge } : {}),
})

/** One chat shown in a pane: its model lease, its timeline controller and the composer's inputs. */
export class OpenChat {
  readonly chatId: ChatID
  readonly model: ChatModel
  readonly timeline: TimelineController
  /** What the session keeps of the composers of chats that were left. */
  readonly drafts: ChatPaneSession["drafts"]
  readonly header: ReadSignal<ChatHeader>
  /**
   * The header's subtitle, the connection state, then
   * an agent that waits for you, then typing and other compose activity (`activity`), then bot status for a
   * direct message with a bot.
   */
  readonly subtitle: ReadSignal<ChatSubtitle>
  /** Who is typing, uploading or recording here (`createChatTyping`); its kind picks the line's dots. */
  readonly activity: ReadSignal<ComposeStatus | undefined>
  /** The core's window as the timeline sees it (for the timeline view's edges and empty state). */
  readonly timelineWindow: ReadSignal<TimelineWindow>
  /** True once the controller was opened with the core's first window. */
  readonly opened: ReadSignal<boolean>
  /**
   * Where the first rows came from: `memory` when the window was ready in the
   * task that opened the chat (resident, or restored from the boot snapshot),
   * `sqlite` when the core's first answer had rows (or the chat is empty),
   * `network` when it answered with none while still loading. Undefined until
   * the controller opens.
   */
  readonly source: ReadSignal<OpenChatSource | undefined>
  #target: ChatPaneTarget
  /** Taken with the target: by the time the place is saved, the pane may be at another. */
  #entry: object | undefined
  readonly #lease: ChatLease
  readonly #typing: ChatTypingModel
  readonly #options: ChatPaneOptions
  readonly #opened = signal(false)
  readonly #source = signal<OpenChatSource | undefined>(undefined)
  readonly #stop: Dispose
  #disposed = false
  readonly #stopAgents: () => void

  constructor(target: ChatPaneTarget, options: ChatPaneOptions) {
    this.#target = target
    this.#options = options
    this.chatId = target.chatId
    this.drafts = options.session.drafts
    this.#entry = options.entry?.()
    const linked = this.#linkedMessage()
    const anchor: WindowAnchor | undefined = linked ? { around: linked } : undefined
    this.#lease = options.session.openChat(target.chatId, anchor)
    const model = this.#lease.model
    this.model = model
    this.header = model.header
    this.opened = { get: () => this.#opened.get(), peek: () => this.#opened.peek() }
    this.source = { get: () => this.#source.get(), peek: () => this.#source.peek() }
    const connection: ReadSignal<DisplayedConnection | undefined> = options.connection ?? options.session.connection
    const isDirect = computed(() => model.header.get().isDirect)
    this.#typing = createChatTyping({ client: options.session.client, chatId: target.chatId, isDirect })
    this.activity = this.#typing.status
    const { client, userId } = options.session
    const agents = client.subscribe({ kind: "agentWork", chatId: target.chatId })
    this.#stopAgents = () => agents.unsubscribe()
    this.subtitle = computed(
      () => {
        const header = model.header.get()
        const work = (agents.resource.get() as AgentWorkResource | undefined)?.work ?? []
        const typing = this.#typing.status.get()?.text
        return chatSubtitle({
          connection: connection.get(),
          waiting: agentWaitsFor(work, userId, (id) => (client.store.row("user", id).get() as UserRow | undefined)?.firstName || "Agent"),
          ...(typing ? { typing } : {}),
          isDirect: header.isDirect,
          peerIsBot: header.peerIsBot,
        })
      },
      { equals: sameSubtitle },
    )

    this.timelineWindow = computed(() => toTimelineWindow(model.window.get()), {
      equals: (a, b) =>
        a.hasOlder === b.hasOlder &&
        a.hasNewer === b.hasNewer &&
        a.atLatest === b.atLatest &&
        a.loading === b.loading &&
        a.contiguousThrough === b.contiguousThrough &&
        a.failed === b.failed &&
        a.failedEdge === b.failedEdge,
    })

    const viewerId = options.session.userId
    this.timeline = createTimelineController({
      viewerId,
      clock: options.clock,
      frames: options.frames,
      request: (range) => model.request(range),
      markRead: (decision) => model.markRead(decision.maxId, { readsAll: decision.kind === "readAll" }),
      savePlace: (place) => this.#savePlace(place),
      messageGone: () => options.hooks?.onMessageGone?.(),
      // The core keeps what the timeline draws and lets go of the rest, or a long visit would hold every page.
      trimmed: () => {
        const kept: RowKey[] = []
        for (const item of this.timeline.rendered.peek()) if (item.kind === "message") kept.push(...(item.album ?? [item.row]).map(rowKeyOf))
        model.trimToRows(kept)
      },
    })

    const onStage = options.hooks?.onStage
    const chatId = target.chatId
    let constructing = true
    this.#stop = scope(() => {
      let previous: readonly TimelineItem[] | undefined
      let lineAbove: MessageID | undefined
      let rowsShown = false
      effect(() => {
        const keys = model.rowKeys.get()
        const rows: MessageRow[] = []
        for (const key of keys) {
          const row = model.row(key).get()
          if (row) rows.push(row)
        }
        const window = model.window.get()
        untracked(() => {
          const boundary = window.unreadBoundary
          const result = timelineItems(
            {
              rows,
              viewerId,
              timeZone: options.timeZone,
              ...(boundary
                ? { unread: { boundary, reachesHistoryStart: !window.hasOlder, ...(lineAbove ? { lineAbove } : {}) } }
                : {}),
            },
            previous,
          )
          previous = result.items
          lineAbove = result.unreadLineAbove
          if (!this.#opened.peek()) {
            if (!window.ready) return
            this.timeline.open({ target: this.#openTarget(window), items: result.items, window: toTimelineWindow(window) })
            this.#source.set(
              constructing ? "memory" : rows.length > 0 || window.loading === "none" ? "sqlite" : "network",
            )
            this.#opened.set(true)
          } else {
            onStage?.("rows", chatId)
            this.timeline.setItems(result.items, toTimelineWindow(window))
            if (onStage) {
              onStage("setItems", chatId)
              queueMicrotask(() => onStage("commit", chatId))
            }
          }
          if (!rowsShown && result.items.length > 0) {
            rowsShown = true
            options.hooks?.onRowsShown?.()
          }
        })
      })
      effect(() => {
        const readState = model.readState.get()
        if (readState) untracked(() => this.timeline.setReadState(readState))
      })
      // An unread line still loading falls back to latest when the connection drops, whatever the header shows of it.
      effect(() => {
        if (options.session.connection.get() === "waitingForNetwork") untracked(() => this.timeline.connectionLost())
      })
    })
    constructing = false
  }

  get target(): ChatPaneTarget {
    return this.#target
  }

  get disposed(): boolean {
    return this.#disposed
  }

  /** The same chat at another destination (a message link): jump there. */
  retarget(target: ChatPaneTarget): void {
    const previous = this.#target
    this.#target = target
    this.#entry = this.#options.entry?.()
    if (target.messageId && target.messageId !== previous.messageId) {
      this.timeline.jumpToMessage(target.messageId, { highlight: true })
    }
  }

  /** The destination was opened again: back to its message. Before the first window, the open itself goes there. */
  reopened(): void {
    const { messageId } = this.#target
    if (messageId && this.#opened.peek()) this.timeline.jumpToMessage(messageId, { highlight: true })
  }

  /** The composer's `send`. The timeline follows the sent message. */
  send = (request: ComposerSendRequest): Promise<ComposerSendOutcome> => {
    const work = this.model.sendFromComposer(request)
    if (request.kind === "send") this.timeline.userSent()
    return work
  }

  /** The composer's `saveDraft`. */
  saveDraft = (text: string, entities: ComposerSendRequest["entities"] | undefined, revision: number, unseen?: UnseenDraft): Promise<void> => this.model.saveDraft(text, entities, revision, unseen)

  /** The draft to start the composer from, read synchronously (a resident chat has it). */
  initialDraft(): { text: string; entities?: ComposerSendRequest["entities"]; revision: number } | undefined {
    const draft = this.model.draft.peek()
    if (!draft) return undefined
    return { text: draft.text, ...(draft.entities ? { entities: draft.entities } : {}), revision: draft.revision }
  }

  /** Leave: save the reading place, stop feeding the controller, release the lease. */
  dispose(): void {
    if (this.#disposed) return
    this.#disposed = true
    this.timeline.leave()
    this.#stop()
    this.#typing.dispose()
    this.#stopAgents()
    this.timeline.dispose()
    this.#lease.release()
  }

  /** The destination's message, until this navigation has been to it. */
  #linkedMessage(): MessageID | undefined {
    return this.#entry && landed.has(this.#entry) ? undefined : this.#target.messageId
  }

  #openTarget(window: ChatWindowState): OpenTarget {
    const linked = this.#linkedMessage()
    if (linked) return { kind: "message", messageId: linked, highlight: true }
    const stored = this.#options.session.workspace.viewState.get<ChatViewState>(this.#target.destination)
    if (stored && isSavedPlace(stored.place)) return { kind: "place", place: stored.place }
    const unread = this.model.readState.peek()?.unreadCount ?? 0
    if (window.unreadBoundary && unread > 0) return { kind: "unread", boundary: window.unreadBoundary }
    return { kind: "latest" }
  }

  /** The timeline has a place to save only once it is where it was told to go. */
  #savePlace(place: SavedPlace | null): void {
    if (this.#entry && this.#target.messageId) landed.add(this.#entry)
    const viewState = this.#options.session.workspace.viewState
    const destination: Destination = { kind: "chat", chatId: this.chatId }
    this.model.readingAt(place?.messageId)
    viewState.set(destination, place ? ({ place } satisfies ChatViewState) : undefined)
  }
}

/**
 * One per pane. `current` is the chat on screen; `show` swaps it. The pane
 * view renders `current` and nothing else, so the swap is one signal write.
 */
export class ChatPaneModel {
  readonly current: ReadSignal<OpenChat | undefined>
  readonly #options: ChatPaneOptions
  readonly #current = signal<OpenChat | undefined>(undefined)
  #stopFollowing: Dispose | undefined
  #stopReopens: Dispose | undefined
  #stopReplaced: Dispose | undefined
  #disposed = false

  constructor(options: ChatPaneOptions) {
    this.#options = options
    this.current = { get: () => this.#current.get(), peek: () => this.#current.peek() }
  }

  /** Show a destination. A destination without a chat clears the pane. */
  show(destination: Destination): void {
    if (this.#disposed) return
    const target = chatPaneTarget(destination)
    const current = this.#current.peek()
    if (current && target && current.chatId === target.chatId) {
      current.retarget(target)
      return
    }
    if (!current && !target) return
    if (current) this.#options.hooks?.onSwitch?.()
    // Open the new chat before releasing the old one, so a chat shown in
    // both (another pane) never drops out of the cache in between.
    const next = target ? new OpenChat(target, this.#options) : undefined
    this.#current.set(next)
    current?.dispose()
    this.#options.hooks?.onChat?.(next)
  }

  /**
   * Show whatever `destination` holds, now and on every change (the pane's
   * entry in the workspace). Replaces an earlier `follow`.
   */
  follow(destination: ReadSignal<Destination>): void {
    this.#stopFollowing?.()
    this.#stopFollowing = effect(() => {
      const next = destination.get()
      untracked(() => this.show(next))
    })
  }

  /**
   * Jump again when what `paneId` already shows is opened once more (the same
   * message link, search hit or notification). Replaces an earlier call.
   */
  jumpOnReopen(workspace: Pick<Workspace, "onOpened">, paneId: PaneId): void {
    this.#stopReopens?.()
    this.#stopReopens = workspace.onOpened((opened) => {
      if (opened.paneId === paneId && !opened.changed) this.#current.peek()?.reopened()
    })
  }

  /**
   * Leave a reply thread that is no more (`ChatWindowState.replacedBy`): on to the one somebody
   * else started first, or back to the chat when the server would not make it. A pane opened for
   * it beside that chat closes. `back` is the Back command, which acts on the focused pane and
   * keeps the browser's history in step. Replaces an earlier call.
   */
  followReplaced(
    workspace: Pick<Workspace, "panes" | "focusedPaneId" | "destination" | "backEntries" | "back" | "closePane" | "replace">,
    paneId: PaneId,
    back: () => void,
  ): void {
    this.#stopReplaced?.()
    this.#stopReplaced = effect(() => {
      const chat = this.#current.get()
      const replacedBy = chat?.model.window.get().replacedBy
      if (!chat || replacedBy === undefined) return
      // After this effect, which reads what leaving changes, and before the next paint.
      queueMicrotask(() => {
        if (this.#current.peek() !== chat) return
        this.#options.hooks?.onReplaced?.(chat.chatId, replacedBy)
        const shows = (destination: Destination = emptyDestination) => chatPaneTarget(destination)?.chatId === replacedBy
        const [behind] = workspace.backEntries(paneId, 1)
        if (shows(behind?.destination)) {
          if (workspace.focusedPaneId.peek() === paneId) back()
          else workspace.back(paneId)
          return
        }
        const beside = workspace.panes.peek().some(({ id }) => id !== paneId && shows(workspace.destination(id)))
        if (!behind && beside) {
          workspace.closePane(paneId)
          return
        }
        const { destination } = chat.target
        const other = destination.kind === "thread" && destination.parentChatId !== replacedBy
        workspace.replace(other ? { ...destination, threadId: replacedBy } : { kind: "chat", chatId: replacedBy }, paneId)
      })
    })
  }

  dispose(): void {
    if (this.#disposed) return
    this.#disposed = true
    this.#stopFollowing?.()
    this.#stopFollowing = undefined
    this.#stopReopens?.()
    this.#stopReopens = undefined
    this.#stopReplaced?.()
    this.#stopReplaced = undefined
    const current = this.#current.peek()
    this.#current.set(undefined)
    current?.dispose()
    if (current) this.#options.hooks?.onChat?.(undefined)
  }
}

/** The structural part of the composer controller that `followDraft` drives. */
export type DraftFollower = {
  followStored(draft: { text: string; entities?: ComposerSendRequest["entities"]; revision: number } | null): void
}

/**
 * Keep the composer on the chat's stored draft: one that arrives after the
 * chat opened cold (or replaces the boot snapshot's copy), and one another
 * tab with the same chat saves, sends or clears. Nothing is said before the
 * core has answered. The composer decides (`followStored`): unsaved typing here wins.
 * Call inside an owner (`createModel`'s scope); returns the disposer.
 */
export const followDraft = (chat: OpenChat, composer: DraftFollower): Dispose =>
  effect(() => {
    if (!chat.model.draftKnown.get()) return
    const draft = chat.model.draft.get()
    untracked(() =>
      composer.followStored(
        draft ? { text: draft.text, ...(draft.entities ? { entities: draft.entities } : {}), revision: draft.revision } : null,
      ),
    )
  })
