/**
 * The sidebar list's controller: windowing, roving focus, keyboard,
 * typeahead, pointer activation, the context menu target and the "unread
 * below" state. Framework-free; the view renders `slotCount` recycled rows
 * (`keyAt(i)` says which chat each shows; see slots.ts) and hands elements to
 * the parts (`scroller`, `listbox`, `slotPart(i)`).
 *
 * What it reads from the model, and nothing else: `rows` (the core's
 * order; never reordered here) with `listMode` and `pinnedCount`,
 * `item(key)`, `folder(key)`, `node(key)`, `selectedChatId`, `dialogByChat`,
 * `mode`, `byActivity`, `prominentUnread`, and it calls `open`, `setExpanded`
 * and `setMode`, and `holdOrder` while the list is in use.
 *
 * Rows are positioned here, imperatively (`transform`, `aria-posinset`,
 * `tabindex`), so a reorder moves elements without rendering a row body.
 */

import { rowKey, type RowKey, type SidebarNeighbor } from "@inline/core-protocol"
import type { ChatID } from "@inline/ids"
import {
  batch,
  computed,
  effect,
  sameKeys,
  signal,
  untracked,
  type Dispose,
  type ReadSignal,
  type Signal,
} from "@inline/reactive"
import {
  combineParts,
  ContextMenuController,
  systemClock,
  Timer,
  type Clock,
  type MenuEntry,
  type Part,
} from "@inline/ui"
import { detectOS, type OpenIntent, type OS } from "@inline/view"
import type { SidebarFolder, SidebarItem, SidebarMode, SidebarModel, SidebarNode, SidebarPlace } from "@inline/view/features"
import { toMenuEntries, type SidebarAction, type SidebarActions } from "./actions"
import { sameActivityStatus, type SidebarActivityStatus, type SidebarTypingSource } from "./activity"
import {
  contentHeight,
  DEFAULT_OVERSCAN,
  firstIndexBelow,
  listGap,
  NO_GAP,
  NO_UNREAD_BELOW,
  rowMetrics,
  rowTop,
  sameGap,
  sameRange,
  sameUnreadBelow,
  scrollToReveal,
  unreadBelow,
  unreadScrollPlan,
  visibleRange,
  windowKeys,
  type IndexRange,
  type ListGap,
  type RowMetrics,
  type SidebarDensity,
  type UnreadBelow,
} from "./geometry"
import { attachFileDrop } from "./file-drop"
import type { SidebarHandle, SidebarSnapshot } from "./handle"
import {
  listKeyAction,
  moveIndex,
  pointerOpenIntent,
  type KeyInput,
  type OpenIntentMap,
} from "./keyboard"
import { LIST_LABEL } from "./labels"
import { dragRow, type Arrangement } from "./reorder"
import { assignSlots, type SlotKeys } from "./slots"
import { TitleTypeahead } from "./typeahead"

/** The part of `SidebarModel` the list uses. */
export type SidebarSource = Pick<
  SidebarModel,
  | "rows"
  | "listMode"
  | "pinnedCount"
  | "item"
  | "folder"
  | "node"
  | "hasFolders"
  | "setExpanded"
  | "selectedChatId"
  | "dialogByChat"
  | "prominentUnread"
  | "open"
  | "mode"
  | "setMode"
  | "byActivity"
  | "amongPinned"
  | "holdOrder"
  | "settleOrder"
> &
  Partial<Pick<SidebarModel, "warm">>

export type SidebarStatus = "loading" | "failed" | "empty" | "list"

export type SidebarOpenEvent = {
  readonly key: RowKey
  readonly chatId?: ChatID
  readonly intent: OpenIntent
  readonly via: "keyboard" | "pointer"
}

/** Callbacks the view keeps current (getters over its props); read when they fire, never captured. */
export type SidebarCallbacks = {
  readonly actions?: SidebarActions
  /** A folder's menu. */
  readonly folderActions?: (folder: SidebarFolder) => readonly SidebarAction[]
  /** Compose activity per chat, for the rows (see `activity.ts`). */
  readonly typingFor?: SidebarTypingSource
  readonly onOpened?: (event: SidebarOpenEvent) => void
  readonly openIntent?: OpenIntentMap
  /** Put a chat or a folder somewhere else (its row was dragged there); false when refused. Without it rows cannot be dragged. */
  readonly onMove?: (moved: SidebarNeighbor, place: SidebarPlace) => Promise<boolean>
  /** Files were dropped on a chat, which was opened for them. Without it no row takes files. */
  readonly onFiles?: (item: SidebarItem, files: readonly File[]) => void
}

export type SidebarControllerOptions = {
  readonly model: SidebarSource
  readonly density?: SidebarDensity
  /** Rows for a finger. Default false. */
  readonly touch?: boolean
  /** Whether the list has a "New thread" row (the view draws it, in `gap`). Default false. */
  readonly newThread?: boolean
  /**
   * True once the core answered the list for the current mode. Until then an
   * empty list is "loading", never "empty", and a mode switch keeps showing
   * the previous list. Without it the list counts as always answered.
   */
  readonly ready?: ReadSignal<boolean>
  /** True when the chats could not be loaded and none are here. */
  readonly failed?: ReadSignal<boolean>
  readonly handle?: SidebarHandle
  readonly os?: OS
  /** For the typeahead's pause. */
  readonly clock?: Clock
  readonly overscan?: number
  /** Assumed before the scroller is measured, so the first render covers a tall window. */
  readonly initialViewportHeight?: number
  readonly label?: string
}

/** How long the pointer rests on a row before its chat loads: rows it only crosses load nothing. */
const WARM_AFTER_MS = 40

/** Marks a row's close button (`SidebarRow.tsx`). */
export const ROW_CLOSE_ATTRIBUTE = "data-row-close"
/** Marks the arrow that shows or hides what is under a row. */
export const ROW_DISCLOSURE_ATTRIBUTE = "data-row-disclosure"

type Keyed = { readonly preventDefault: () => void; readonly defaultPrevented?: boolean }

let nextListId = 1

const prefersReducedMotion = (): boolean =>
  typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches

const EMPTY_INDICES: readonly number[] = Object.freeze([])
const NONE: ReadSignal<undefined> = computed(() => undefined)
const NO_TARGET: ReadSignal<boolean> = computed(() => false)
/** Cached activity signals kept at most; past it the cache is dropped and rows get fresh ones. */
const ACTIVITY_CACHE_LIMIT = 1024

/** After a list change: soon, but in its own task. */
const UNREAD_COUNT_DELAY = 50
/** After scrolling stops: picks up unread changes that did not move a row. */
const UNREAD_SCROLL_DELAY = 250

const sameNumbers = (a: readonly number[], b: readonly number[]) =>
  a === b || (a.length === b.length && a.every((value, index) => value === b[index]))

export class SidebarController {
  readonly model: SidebarSource
  readonly metrics: RowMetrics
  readonly os: OS
  readonly label: string
  /** The listbox's ID; option IDs derive from it. */
  readonly listId: string

  readonly mode: ReadSignal<SidebarMode>
  /** The keys shown: the model's list, or the previous one while a new mode loads. */
  readonly displayKeys: ReadSignal<readonly RowKey[]>
  readonly status: ReadSignal<SidebarStatus>
  /** True while the shown list is not the current mode's answer. */
  readonly busy: ReadSignal<boolean>
  /** The row of the chat shown in the focused pane, if it is in the list. */
  readonly selectedKey: ReadSignal<RowKey | undefined>
  /** The roving tab stop: the focused row while the list has focus, else the selected row. */
  readonly currentKey: ReadSignal<RowKey | undefined>
  readonly hasFocus: ReadSignal<boolean>
  readonly range: ReadSignal<IndexRange>
  /** The rows to show, in list order: the visible range plus the current row. */
  readonly windowKeys: ReadSignal<readonly RowKey[]>
  /** Which key each recycled row shows; a key keeps its slot while it stays in the window. */
  readonly slotKeys: ReadSignal<SlotKeys>
  /** How many recycled rows the list renders. Grows with the window; rarely shrinks. */
  readonly slotCount: ReadSignal<number>
  /** The room between the rows for the line under the pinned chats and for "New thread". */
  readonly gap: ReadSignal<ListGap>
  /** The row that takes what is dragged over it when it is let go: a folder a chat's row, a chat files. */
  readonly dropTarget: ReadSignal<RowKey | undefined>
  /** Whether a pinned chat's row says so with a pin: where no line sets them apart. */
  readonly pinMarks: ReadSignal<boolean>
  readonly contentHeight: ReadSignal<number>
  /** Prominent unread rows below the viewport. Tracking starts after the first paint. */
  readonly unreadBelow: ReadSignal<UnreadBelow>
  /** The row menu. */
  readonly contextMenu: ContextMenuController
  /** The row the context menu is open for. */
  readonly contextKey: ReadSignal<RowKey | undefined>

  #callbacks: SidebarCallbacks = {}
  readonly #activitySignals = new Map<RowKey, ReadSignal<SidebarActivityStatus | undefined>>()
  readonly #ready: ReadSignal<boolean>
  readonly #scrollTop = signal(0)
  readonly #viewportHeight: Signal<number>
  readonly #focused = signal<RowKey | undefined>(undefined)
  readonly #hasFocus = signal(false)
  readonly #contextKey = signal<RowKey | undefined>(undefined)
  readonly #unreadEnabled = signal(false)
  readonly #unreadIndices = signal<readonly number[]>(EMPTY_INDICES, { equals: sameNumbers })
  readonly #unreadTimer: Timer
  readonly #unreadScrollTimer: Timer
  readonly #index: ReadSignal<ReadonlyMap<RowKey, number>>
  readonly #typeahead: TitleTypeahead
  readonly #slotElements: (HTMLElement | undefined)[] = []
  readonly #slotOfElement = new WeakMap<Element, number>()
  readonly #slotParts: Part[] = []
  readonly #slotKeySignals: ReadSignal<RowKey | undefined>[] = []
  readonly #slotIndex: ReadSignal<ReadonlyMap<RowKey, number>>
  readonly #warmTimer: Timer
  readonly #contextSignals = new Map<RowKey, ReadSignal<boolean>>()
  readonly #disposers: Dispose[] = []
  /** The keys as the model has them, and how a drag shows them (`reorder.ts`). */
  readonly #listed: ReadSignal<readonly RowKey[]>
  /** The gap with that many pinned chats. */
  readonly #gapOf: (pinned: number) => ListGap
  readonly #arranged = signal<Arrangement | undefined>(undefined)
  readonly #filesOver = signal<RowKey | undefined>(undefined)
  readonly #clock: Clock
  #endDrag: Dispose | undefined
  #scroller: HTMLElement | null = null
  #listbox: HTMLElement | null = null
  #pendingFocus: RowKey | undefined
  #focusHint = 0
  #disposed = false

  constructor(options: SidebarControllerOptions) {
    this.model = options.model
    this.metrics = rowMetrics(options.density ?? "standard", options.touch)
    this.os = options.os ?? detectOS(typeof navigator === "undefined" ? undefined : navigator)
    this.label = options.label ?? LIST_LABEL
    this.listId = `sidebar-list-${nextListId++}`
    this.#ready = options.ready ?? computed(() => true)
    this.#viewportHeight = signal(options.initialViewportHeight ?? 900)
    this.#typeahead = new TitleTypeahead(options.clock ? { clock: options.clock } : {})
    this.#clock = options.clock ?? systemClock
    this.#unreadTimer = new Timer(this.#clock)
    this.#unreadScrollTimer = new Timer(this.#clock)
    this.#warmTimer = new Timer(this.#clock)
    this.mode = this.model.mode
    this.hasFocus = this.#hasFocus
    this.contextKey = this.#contextKey
    const overscan = options.overscan ?? DEFAULT_OVERSCAN
    const rowHeight = this.metrics.rowHeight

    // A mode switch empties the model's list until the core answers; keep the
    // previous list on screen meanwhile instead of flashing empty.
    const model = this.model
    const listOf = (keys: readonly RowKey[]) => ({ keys, mode: model.listMode.get(), pinned: model.pinnedCount.get() })
    let held = untracked(() => listOf(model.rows.get()))
    const list = computed(() => {
      const next = listOf(model.rows.get())
      if (next.keys.length > 0 || this.#ready.get()) held = next
      return held
    })
    this.#listed = computed(() => list.get().keys)
    this.#gapOf = (pinned) => listGap({ mode: list.get().mode, pinned, rowHeight, newThread: options.newThread ?? false })
    this.displayKeys = computed(
      () => {
        const keys = this.#listed.get()
        return this.#arranged.get()?.order(keys) ?? keys
      },
      { equals: sameKeys },
    )
    this.status = computed(() => {
      if (this.displayKeys.get().length > 0) return "list"
      if (options.failed?.get()) return "failed"
      return this.#ready.get() ? "empty" : "loading"
    })
    this.busy = computed(() => !this.#ready.get())
    this.gap = computed(
      () => {
        const status = this.status.get()
        if (status !== "list" && status !== "empty") return NO_GAP
        // A dragged row counts on the side of the line where it shows.
        return this.#gapOf(this.#arranged.get()?.pinned?.() ?? list.get().pinned)
      },
      { equals: sameGap },
    )
    this.dropTarget = computed(() => this.#arranged.get()?.onto ?? this.#filesOver.get())
    this.pinMarks = computed(() => list.get().mode !== "inbox")
    this.#index = computed(() => {
      const map = new Map<RowKey, number>()
      const keys = this.displayKeys.get()
      for (let index = 0; index < keys.length; index++) map.set(keys[index]!, index)
      return map
    })
    this.selectedKey = computed(() => {
      const chatId = this.model.selectedChatId.get()
      if (chatId === undefined) return undefined
      const key = this.model.dialogByChat.get().get(chatId)
      return key !== undefined && this.#index.get().has(key) ? key : undefined
    })
    this.currentKey = computed(() => {
      const index = this.#index.get()
      const focused = this.#focused.get()
      if (this.#hasFocus.get() && focused !== undefined && index.has(focused)) return focused
      const chatId = this.model.selectedChatId.get()
      const selected = chatId === undefined ? undefined : this.model.dialogByChat.get().get(chatId)
      return this.#shown(selected) ?? this.#shown(focused) ?? this.displayKeys.get()[0]
    })
    this.range = computed(
      () =>
        visibleRange(
          { scrollTop: this.#scrollTop.get(), height: this.#viewportHeight.get() },
          this.displayKeys.get().length,
          rowHeight,
          overscan,
          this.gap.get(),
        ),
      { equals: sameRange },
    )
    this.windowKeys = computed(
      () => {
        const current = this.currentKey.get()
        const extra = current === undefined ? undefined : this.#index.get().get(current)
        return windowKeys(this.displayKeys.get(), this.range.get(), extra)
      },
      { equals: sameKeys },
    )
    let slots: SlotKeys = []
    this.slotKeys = computed(() => {
      slots = assignSlots(slots, this.windowKeys.get())
      return slots
    })
    this.slotCount = computed(() => this.slotKeys.get().length)
    this.#slotIndex = computed(() => {
      const map = new Map<RowKey, number>()
      this.slotKeys.get().forEach((key, slot) => {
        if (key !== undefined) map.set(key, slot)
      })
      return map
    })
    this.contentHeight = computed(() => contentHeight(this.displayKeys.get().length, rowHeight, this.gap.get()))

    // Every prominent unread row's index, counted off the critical path: it
    // reads every item, and every item depends on the selection, so a
    // tracked count would re-derive thousands of items in the frame that
    // paints a chat switch. Recounted a moment after the list changes and
    // after scrolling stops (see `#scheduleUnreadCount`).
    this.unreadBelow = computed(
      () => {
        const indices = this.#unreadIndices.get()
        if (indices.length === 0) return NO_UNREAD_BELOW
        const viewport = { scrollTop: this.#scrollTop.get(), height: this.#viewportHeight.get() }
        return unreadBelow(indices, firstIndexBelow(viewport, rowHeight, this.gap.get()))
      },
      { equals: sameUnreadBelow },
    )

    this.contextMenu = new ContextMenuController({
      label: "Chat actions",
      items: () => this.#menuEntries(),
      shouldOpen: (event) => this.#shouldOpenMenu(event),
      onOpenChange: (open) => {
        if (open) return this.model.holdOrder(Infinity)
        this.#contextKey.set(undefined)
        this.model.holdOrder()
      },
    })

    // Position, number and tab-index every mounted row when the list, the
    // count or the gap changes. No row binding runs for this.
    this.#disposers.push(
      effect(() => {
        const slotKeys = this.slotKeys.get()
        const index = this.#index.get()
        const count = this.displayKeys.get().length
        this.gap.get()
        untracked(() => {
          const current = this.currentKey.peek()
          slotKeys.forEach((key, slot) => {
            const element = this.#slotElements[slot]
            if (element) this.#place(element, key, index, count, current)
          })
        })
      }),
    )
    // A new current row moves the tab stop: two elements change, not every row.
    let tabStop: RowKey | undefined
    this.#disposers.push(
      effect(() => {
        const current = this.currentKey.get()
        untracked(() => {
          if (tabStop !== undefined && tabStop !== current) {
            const previous = this.#elementOf(tabStop)
            if (previous && previous.dataset.sidebarKey === tabStop) previous.tabIndex = -1
          }
          const next = current === undefined ? undefined : this.#elementOf(current)
          if (next && next.tabIndex !== 0) next.tabIndex = 0
          tabStop = current
        })
      }),
    )
    // The focused row left the list (closed, archived, a mode switch): its
    // element now shows another chat or nothing. Move focus to the neighbor.
    this.#disposers.push(
      effect(() => {
        const index = this.#index.get()
        untracked(() => {
          const focused = this.#focused.peek()
          if (this.#hasFocus.peek() && focused !== undefined && !index.has(focused)) {
            queueMicrotask(() => this.#restoreFocus())
          }
        })
      }),
    )
    this.#disposers.push(
      effect(() => {
        if (!this.#unreadEnabled.get()) return
        this.displayKeys.get()
        // A chat read, or a message arriving, without the list moving.
        this.model.prominentUnread.get()
        untracked(() => this.#scheduleUnreadCount(this.#unreadTimer, UNREAD_COUNT_DELAY))
      }),
      effect(() => {
        if (!this.#unreadEnabled.get()) return
        this.#scrollTop.get()
        untracked(() => this.#scheduleUnreadCount(this.#unreadScrollTimer, UNREAD_SCROLL_DELAY))
      }),
      () => {
        this.#unreadTimer.stop()
        this.#unreadScrollTimer.stop()
      },
    )
    // Reveal the selected chat when the selection changes from elsewhere
    // (next and previous chat, a link), as the Mac sidebar does.
    const { handle } = options
    let last = handle?.place?.selected
    if (handle?.place) this.#scrollTop.set(handle.place.scrollTop)
    this.#disposers.push(
      effect(() => {
        const key = this.selectedKey.get()
        untracked(() => {
          // The one it was at: the list is where the user left it, in view or not.
          if (key !== undefined && key !== last && !this.#hasFocus.peek()) this.#revealKey(key)
          if (key !== undefined) last = key
        })
      }),
    )
    if (handle) {
      this.#disposers.push(
        () => (handle.place = { scrollTop: this.#scrollTop.peek(), selected: last }),
        handle.bind({
          focus: (quiet) => this.focus(quiet),
          revealSelected: () => this.revealSelected(),
          snapshot: () => this.snapshot(),
        }),
      )
    }
  }

  // MARK: Callbacks and parts

  /** The view calls this once per controller, with getters over its latest props. */
  setCallbacks(callbacks: SidebarCallbacks): void {
    this.#callbacks = callbacks
  }

  /**
   * The compose activity a row shows for `key`, per key so a change updates
   * that row alone. Undefined while nobody composes, or without `typingFor`.
   * Equal statuses keep the value, so a refresh of the same activity changes
   * nothing.
   */
  activityOf(key: RowKey | undefined): ReadSignal<SidebarActivityStatus | undefined> {
    if (key === undefined) return NONE
    let cached = this.#activitySignals.get(key)
    if (!cached) {
      if (this.#activitySignals.size >= ACTIVITY_CACHE_LIMIT) this.#activitySignals.clear()
      cached = computed(
        () => {
          const source = this.#callbacks.typingFor
          if (!source) return undefined
          const item = this.model.item(key).get()
          if (!item) return undefined
          return source(item)?.get()?.status
        },
        { equals: sameActivityStatus },
      )
      this.#activitySignals.set(key, cached)
    }
    return cached
  }

  /** Whether `key`'s row is the context menu's target, per key so one row updates. */
  isContextTarget(key: RowKey): ReadSignal<boolean> {
    let cached = this.#contextSignals.get(key)
    if (!cached) {
      if (this.#contextSignals.size > 512) {
        // Keep the ones mounted rows use; the rest are recreated on demand.
        for (const cachedKey of this.#contextSignals.keys()) {
          if (!this.#slotIndex.peek().has(cachedKey)) this.#contextSignals.delete(cachedKey)
        }
      }
      cached = computed(() => this.#contextKey.get() === key)
      this.#contextSignals.set(key, cached)
    }
    return cached
  }

  /** The context-target flag for a slot's key, or a constant false for an empty slot. */
  contextTargetOf(key: RowKey | undefined): ReadSignal<boolean> {
    return key === undefined ? NO_TARGET : this.isContextTarget(key)
  }

  /** The item signal for a slot's key, or a constant undefined for an empty slot. */
  itemOf(key: RowKey | undefined): ReadSignal<SidebarItem | undefined> {
    return key === undefined ? NONE : this.model.item(key)
  }

  /** The same for the folder a slot shows, when it is one. */
  folderOf(key: RowKey | undefined): ReadSignal<SidebarFolder | undefined> {
    return key === undefined ? NONE : this.model.folder(key)
  }

  /** The same for where a slot's row stands. */
  nodeOf(key: RowKey | undefined): ReadSignal<SidebarNode | undefined> {
    return key === undefined ? NONE : this.model.node(key)
  }

  /** How far in a row stands: a dragged one where it would be. Reads signals. */
  depthOf(key: RowKey): number {
    const dragged = this.#arranged.get()?.depth
    return dragged?.key === key ? dragged.depth : (this.model.node(key).get()?.depth ?? 0)
  }

  /** The chat recycled row `slot` shows. Per slot, so a slot's bindings run only when its key changes. */
  keyAt(slot: number): ReadSignal<RowKey | undefined> {
    return (this.#slotKeySignals[slot] ??= computed(() => this.slotKeys.get()[slot]))
  }

  /** The option element of recycled row `slot`. Stable per slot. */
  slotPart(slot: number): Part {
    let part = this.#slotParts[slot]
    if (!part) {
      part = { attach: (element) => this.#attachSlot(slot, element) }
      this.#slotParts[slot] = part
    }
    return part
  }

  /** The scrolling element. */
  readonly scroller: Part = { attach: (element) => this.#attachScroller(element) }

  /** The listbox element: keyboard, focus, clicks and the context menu target. */
  readonly listbox: Part = combineParts({ attach: (element) => this.#attachListbox(element) }, {
    attach: (element) => this.contextMenu.target.attach(element),
  })

  /** What stands in the gap: the line, and "New thread" below it. Placed here, as the rows are. */
  readonly line: Part = { attach: (element) => this.#attachInGap(element, () => 0) }
  readonly newThread: Part = {
    attach: (element) => {
      this.#sizeRow(element)
      return this.#attachInGap(element, (gap) => gap.line)
    },
  }

  // MARK: Commands

  /** Focus the current row (the "focus sidebar" command). `quiet`: without its ring, after a press. */
  focus(quiet?: boolean): boolean {
    const key = this.currentKey.peek()
    if (key === undefined) {
      this.#listbox?.focus({ preventScroll: true })
      return this.#listbox !== null
    }
    return this.focusKey(key, quiet)
  }

  /** Move keyboard focus to `key`'s row, scrolling it into view. */
  focusKey(key: RowKey, quiet?: boolean): boolean {
    const index = this.#index.peek().get(key)
    if (index === undefined || this.#disposed) return false
    this.#focusHint = index
    batch(() => {
      this.#focused.set(key)
      this.#hasFocus.set(true)
    })
    this.#reveal(index)
    const element = this.#elementOf(key)
    if (element) {
      this.#pendingFocus = undefined
      // `focusVisible` is newer than TypeScript's list; a browser without it decides for itself.
      element.focus({ preventScroll: true, ...(quiet ? { focusVisible: false } : {}) } as FocusOptions)
    } else {
      // A new slot, whose row the view creates on the next update (the current row is always in the window).
      this.#pendingFocus = key
    }
    return true
  }

  revealSelected(): boolean {
    const key = this.selectedKey.peek()
    return key !== undefined && this.#revealKey(key)
  }

  /** Open `key`'s chat, or a folder in the list. Keyboard focus stays where it is; `onOpened` may move it. */
  activate(key: RowKey, intent: OpenIntent, via: SidebarOpenEvent["via"]): void {
    if (this.model.folder(key).peek()) return void (intent === "here" && this.toggle(key))
    const item = this.model.item(key).peek()
    this.model.open(key, intent)
    this.#callbacks.onOpened?.({ key, ...(item ? { chatId: item.chatId } : {}), intent, via })
  }

  /** Show or hide what is under a row. */
  toggle(key: RowKey): void {
    const expanded = this.model.node(key).peek()?.expanded
    if (expanded !== undefined) this.model.setExpanded(key, !expanded)
  }

  setMode(mode: SidebarMode): void {
    this.#typeahead.reset()
    this.model.setMode(mode)
  }

  /**
   * A key pressed in the list. Returns true (and prevents the default) when
   * the list handled it. Keys it does not handle reach the app's shortcuts.
   */
  handleKeyDown(event: KeyInput & Keyed): boolean {
    if (event.defaultPrevented) return false
    const action = listKeyAction(event, {
      os: this.os,
      typeaheadActive: this.#typeahead.active,
      rtl: this.#listbox !== null && getComputedStyle(this.#listbox).direction === "rtl",
      ...(this.#callbacks.openIntent ? { openIntent: this.#callbacks.openIntent } : {}),
    })
    if (!action) return false
    this.model.holdOrder()
    const keys = this.displayKeys.peek()
    const current = this.currentKey.peek()
    const currentIndex = current === undefined ? -1 : (this.#index.peek().get(current) ?? -1)
    switch (action.kind) {
      case "move": {
        this.#typeahead.reset()
        const page = Math.floor(this.#viewportHeight.peek() / this.metrics.rowHeight) - 1
        const next = moveIndex(action.to, currentIndex, keys.length, page)
        const key = keys[next]
        if (key !== undefined) this.focusKey(key)
        event.preventDefault()
        return true
      }
      case "open": {
        this.#typeahead.reset()
        if (current === undefined) return false
        event.preventDefault()
        this.activate(current, action.intent, "keyboard")
        return true
      }
      case "expand":
      case "collapse": {
        this.#typeahead.reset()
        if (current === undefined) return false
        const { expanded, parent } = this.model.node(current).peek() ?? {}
        const opens = action.kind === "expand"
        // An open row goes on to the first one in it; one with nothing to close, to the one it is in.
        const next = opens ? (expanded ? keys[currentIndex + 1] : undefined) : expanded ? undefined : parent
        if (next !== undefined) this.focusKey(next)
        else if (expanded === !opens) this.model.setExpanded(current, opens)
        else return false
        event.preventDefault()
        return true
      }
      case "close": {
        this.#typeahead.reset()
        if (current === undefined || !this.close(current)) return false
        event.preventDefault()
        return true
      }
      case "type": {
        event.preventDefault()
        const match = this.#typeahead.type(
          action.char,
          keys.length,
          (index) => {
            const key = keys[index]
            return key === undefined ? undefined : (this.model.item(key).peek() ?? this.model.folder(key).peek())?.title
          },
          currentIndex,
        )
        const key = keys[match]
        if (key !== undefined) this.focusKey(key)
        return true
      }
    }
  }

  /**
   * Whether a row offers its close button (and Delete): in the open list,
   * for a chat that is not pinned or in a pinned folder, as on the Mac. Reads signals.
   */
  closable(item: SidebarItem): boolean {
    if (this.mode.get() !== "inbox" || item.pinned || this.#callbacks.actions === undefined) return false
    const parent = this.model.node(item.key).get()?.parent
    return parent === undefined || this.model.folder(parent).get()?.pinned !== true
  }

  /** Run a row's "Close from Sidebar". False when the row does not offer it. */
  close(key: RowKey): boolean {
    const item = this.model.item(key).peek()
    if (!item || !untracked(() => this.closable(item))) return false
    const action = untracked(() => this.#callbacks.actions?.(item))?.find((entry) => entry.id === "close")
    if (!action || (action.kind !== undefined && action.kind !== "action")) return false
    action.run()
    return true
  }

  /**
   * Make `key` the context menu's row, as a secondary click on it does.
   * False when the caller gave no actions for it (the browser's menu shows).
   */
  targetMenu(key: RowKey): boolean {
    if (untracked(() => this.#actionsFor(key)).length === 0) return false
    this.#contextKey.set(key)
    return true
  }

  /** Scroll to the nearest prominent unread row below the viewport, centered (Mac). */
  revealUnreadBelow(): boolean {
    const target = this.unreadBelow.peek().target
    if (target === undefined) return false
    const rowHeight = this.metrics.rowHeight
    const top = rowTop(target, rowHeight, this.gap.peek())
    const plan = unreadScrollPlan({
      currentOffset: this.#scrollTop.peek(),
      targetTop: top,
      targetBottom: top + rowHeight,
      viewportHeight: this.#viewportHeight.peek(),
      contentHeight: this.contentHeight.peek(),
    })
    const scroller = this.#scroller
    if (!scroller || prefersReducedMotion()) {
      this.#scrollTo(plan.targetOffset)
      return true
    }
    if (plan.usesLongDistanceJump) this.#scrollTo(plan.animatedStartOffset)
    scroller.scrollTo({ top: plan.targetOffset, behavior: "smooth" })
    return true
  }

  /** The scroll position and height, as the scroller reports them. Tests call it directly. */
  setViewport(scrollTop: number, height: number): void {
    batch(() => {
      this.#scrollTop.set(scrollTop)
      this.#viewportHeight.set(height)
    })
  }

  /** Start tracking unread rows below the viewport. The scroller does it after the first paint. */
  trackUnreadBelow(): void {
    this.#unreadEnabled.set(true)
  }

  /** Plain data for labs and tests. */
  snapshot(): SidebarSnapshot {
    return {
      count: this.displayKeys.peek().length,
      status: this.status.peek(),
      range: this.range.peek(),
      rendered: this.windowKeys.peek().length,
      currentKey: this.currentKey.peek(),
      selectedKey: this.selectedKey.peek(),
      hasFocus: this.#hasFocus.peek(),
      unreadBelow: this.unreadBelow.peek(),
      contextKey: this.#contextKey.peek(),
      typeahead: this.#typeahead.buffer,
      slots: this.slotCount.peek(),
    }
  }

  dispose(): void {
    if (this.#disposed) return
    this.#disposed = true
    for (const dispose of this.#disposers.splice(0)) dispose()
    this.#typeahead.reset()
    this.contextMenu.dispose()
    this.#slotElements.length = 0
    this.#contextSignals.clear()
    this.#activitySignals.clear()
  }

  // MARK: Internals

  /** The row of `key`, or the closed one it is in. Reads signals. */
  #shown(key: RowKey | undefined): RowKey | undefined {
    const index = this.#index.get()
    let shown = key
    while (shown !== undefined && !index.has(shown)) shown = this.model.node(shown).get()?.parent
    return shown
  }

  #indexOf(key: RowKey | undefined): number {
    return key === undefined ? -1 : (this.#index.peek().get(key) ?? -1)
  }

  #revealKey(key: RowKey): boolean {
    const index = this.#indexOf(key)
    if (index < 0) return false
    this.#reveal(index)
    return true
  }

  #reveal(index: number): void {
    const top = scrollToReveal(
      index,
      { scrollTop: this.#scrollTop.peek(), height: this.#viewportHeight.peek() },
      this.displayKeys.peek().length,
      this.metrics.rowHeight,
      this.gap.peek(),
    )
    if (top !== undefined) this.#scrollTo(top)
  }

  #scrollTo(top: number): void {
    // The signal moves at once so the window includes the target in this task.
    this.#scrollTop.set(top)
    this.#applyScroll()
  }

  /**
   * The list's height, then the offset. A browser cuts a scroll to the room
   * there is and sends no event for it, so rows that arrive together with the
   * scroll (the first list, a new chat at the end) need their room first.
   */
  #applyScroll(): void {
    if (!this.#scroller || !this.#listbox) return
    this.#fitList()
    this.#scroller.scrollTop = this.#scrollTop.peek()
  }

  #fitList(): void {
    const height = `${this.contentHeight.peek()}px`
    if (this.#listbox && this.#listbox.style.height !== height) this.#listbox.style.height = height
  }

  /** Both elements are here: put the list where the window already is, then go by what the scroller says. */
  #startScroll(): void {
    if (!this.#scroller || !this.#listbox) return
    this.#applyScroll()
    this.setViewport(this.#scroller.scrollTop, this.#scroller.clientHeight)
  }

  #elementOf(key: RowKey): HTMLElement | undefined {
    const slot = this.#slotIndex.peek().get(key)
    return slot === undefined ? undefined : this.#slotElements[slot]
  }

  /** Point a recycled element at `key`: position, numbering, ID, tab stop. An empty slot is hidden by the view. */
  #place(
    element: HTMLElement,
    key: RowKey | undefined,
    index: ReadonlyMap<RowKey, number>,
    count: number,
    current: RowKey | undefined,
  ): void {
    const position = key === undefined ? undefined : index.get(key)
    if (key === undefined || position === undefined) {
      element.tabIndex = -1
      element.removeAttribute("id")
      element.removeAttribute("aria-posinset")
      delete element.dataset.sidebarKey
      return
    }
    const arranged = this.#arranged.peek()
    const lifted = arranged?.lifted === key
    // Rows make room for a dragged one, which is under the pointer; an element that starts to show another chat is simply there.
    element.style.transition = arranged && !lifted && element.dataset.sidebarKey === key ? arranged.glide : ""
    if (!lifted) element.style.transform = `translateY(${rowTop(position, this.metrics.rowHeight, this.gap.peek())}px)`
    element.id = `${this.listId}-${key}`
    element.dataset.sidebarKey = key
    element.setAttribute("aria-posinset", String(position + 1))
    element.setAttribute("aria-setsize", String(count))
    element.tabIndex = key === current ? 0 : -1
  }

  /** A row's painted box: its place less the 1 px between two. */
  #sizeRow(element: HTMLElement): void {
    element.style.height = `${this.metrics.rowHeight - 1}px`
  }

  #attachSlot(slot: number, element: HTMLElement): Dispose {
    this.#slotElements[slot] = element
    this.#slotOfElement.set(element, slot)
    element.setAttribute("role", "option")
    this.#sizeRow(element)
    const key = this.slotKeys.peek()[slot]
    this.#place(element, key, this.#index.peek(), this.displayKeys.peek().length, this.currentKey.peek())
    if (key !== undefined && this.#pendingFocus === key) {
      this.#pendingFocus = undefined
      element.focus({ preventScroll: true })
    }
    return () => {
      const hadFocus = element.ownerDocument.activeElement === element
      if (this.#slotElements[slot] === element) this.#slotElements[slot] = undefined
      // A trimmed slot that had focus: keep focus in the list.
      if (hadFocus && !this.#disposed) queueMicrotask(() => this.#restoreFocus())
    }
  }

  #attachInGap(element: HTMLElement, below: (gap: ListGap) => number): Dispose {
    return effect(() => {
      const gap = this.gap.get()
      // It makes room for a dragged row as the rows do.
      element.style.transition = this.#arranged.get()?.glide ?? ""
      element.style.transform = `translateY(${rowTop(gap.at, this.metrics.rowHeight) + below(gap)}px)`
    })
  }

  /** Each timer debounces its own trigger: list and unread changes, scrolling. */
  #scheduleUnreadCount(timer: Timer, delay: number): void {
    if (this.#disposed) return
    timer.start(delay, () => this.#countUnread())
  }

  /** Untracked: peeks every item once. Runs on a timer, never inside a frame's patch. */
  #countUnread(): void {
    if (this.#disposed) return
    const keys = this.displayKeys.peek()
    const indices: number[] = []
    untracked(() => {
      for (let index = 0; index < keys.length; index++) {
        const item = this.model.item(keys[index]!).peek()
        if ((item?.hasUnread && item.prominent) || this.model.node(keys[index]!).peek()?.hidden?.prominent) indices.push(index)
      }
    })
    this.#unreadIndices.set(indices)
  }

  /** Called when a row that had focus went: the browser may already have dropped focus to the page. */
  #restoreFocus(): void {
    if (this.#disposed || !this.#listbox) return
    const doc = this.#listbox.ownerDocument
    const active = doc.activeElement
    // Focus went somewhere else on purpose: leave it.
    if (active && active !== doc.body && !this.#listbox.contains(active)) return
    const keys = this.displayKeys.peek()
    if (keys.length === 0) {
      this.#listbox.focus({ preventScroll: true })
      return
    }
    const key = untracked(() => this.#shown(this.#focused.peek())) ?? keys[Math.min(this.#focusHint, keys.length - 1)]
    if (key !== undefined) this.focusKey(key)
  }

  #attachScroller(element: HTMLElement): Dispose {
    this.#scroller = element
    this.#startScroll()
    const onScroll = () => this.#scrollTop.set(element.scrollTop)
    element.addEventListener("scroll", onScroll, { passive: true })
    const resize =
      typeof ResizeObserver === "function"
        ? new ResizeObserver(() => this.#viewportHeight.set(element.clientHeight))
        : undefined
    resize?.observe(element)
    // Unread tracking reads every item; start it after the first paint.
    let timer: ReturnType<typeof setTimeout> | undefined
    const frame =
      typeof requestAnimationFrame === "function"
        ? requestAnimationFrame(() => {
            timer = setTimeout(() => this.trackUnreadBelow(), 0)
          })
        : undefined
    if (frame === undefined) timer = setTimeout(() => this.trackUnreadBelow(), 0)
    return () => {
      element.removeEventListener("scroll", onScroll)
      resize?.disconnect()
      if (frame !== undefined) cancelAnimationFrame(frame)
      if (timer !== undefined) clearTimeout(timer)
      if (this.#scroller === element) this.#scroller = null
    }
  }

  #attachListbox(element: HTMLElement): Dispose {
    this.#listbox = element
    element.id = this.listId
    element.setAttribute("role", "listbox")
    element.setAttribute("aria-label", this.label)
    element.setAttribute("aria-orientation", "vertical")
    element.tabIndex = -1
    const stopHeight = effect(() => {
      this.contentHeight.get()
      untracked(() => this.#fitList())
    })
    this.#startScroll()
    const onKeyDown = (event: KeyboardEvent) => {
      if (this.handleKeyDown(event)) event.stopPropagation()
    }
    // The press that opened a chat, or dragged a row: its click must not open it again. A click with no press (`detail` 0: assistive technology) opens.
    let pressed = false
    const on = (event: MouseEvent, attribute: string) =>
      event.button === 0 && event.target instanceof Element && event.target.closest(`[${attribute}]`) !== null
    /** What a press on one of a row's buttons does with its row. */
    const buttonAt = (event: MouseEvent) =>
      on(event, ROW_CLOSE_ATTRIBUTE) ? (key: RowKey) => void this.close(key) : on(event, ROW_DISCLOSURE_ATTRIBUTE) ? (key: RowKey) => this.toggle(key) : undefined
    const onClick = (event: MouseEvent) => {
      const press = buttonAt(event)
      if (press) {
        pressed = false
        const key = this.#keyFromTarget(event.target)
        if (key !== undefined) press(key)
        return
      }
      const handled = pressed && event.detail > 0 && event.button === 0
      pressed = false
      if (!handled) this.#onPointerActivate(event)
    }
    const onMouseDown = (event: MouseEvent) => {
      pressed = false
      const key = this.#keyFromTarget(event.target)
      if (key === undefined) return
      if (buttonAt(event)) {
        // The click acts. Focus stays where it is, and letting go beside the button does not open the row.
        event.preventDefault()
        pressed = true
        return
      }
      // No middle-button autoscroll over rows (auxclick opens in a new tab), and a press that asks for
      // the row's menu leaves focus alone: the menu gives it back to the composer.
      if (event.button !== 0 || event.ctrlKey) event.preventDefault()
      if (this.model.folder(key).peek()) {
        // The click opens it, for the press may drag it. Whoever writes a message goes on writing.
        event.preventDefault()
        if (event.button === 0 && !event.ctrlKey && this.#hasFocus.peek()) this.focusKey(key, true)
        return
      }
      // A plain press opens at once, as a Mac source list selects on mouse down; with a modifier (and Control-click, the
      // Mac's secondary click) the click decides. A touch sends this only for a tap, after the finger lifts.
      if (event.button !== 0 || event.ctrlKey || pointerOpenIntent(event, this.os, this.#callbacks.openIntent) !== "here" || event.shiftKey) return
      pressed = true
      // Focus the row now: the browser would do it after this handler, taking focus back from the composer the chat opens with.
      event.preventDefault()
      this.focusKey(key)
      this.activate(key, "here", "pointer")
    }
    const onPointerDown = (event: PointerEvent) => {
      this.#endDrag?.()
      const move = this.#callbacks.onMove
      const key = this.#keyFromTarget(event.target)
      const row = key !== undefined && this.#elementOf(key)
      const scroller = this.#scroller
      // Only the open chats have an order of their own.
      if (!move || !row || !scroller || this.mode.peek() !== "inbox" || buttonAt(event)) return
      // A reply thread stands under its chat.
      const parent = this.model.node(key!).peek()?.parent
      if (parent !== undefined && !this.model.folder(parent).peek()) return
      const byActivity = this.model.byActivity.peek()
      if (byActivity && !untracked(() => this.model.amongPinned(key!))) return
      // Now: the press opens the chat, which can move its row.
      const grab = event.clientY - row.getBoundingClientRect().top
      const host = {
        keys: this.#listed,
        item: (key: RowKey) => this.model.item(key).get(),
        folder: (key: RowKey) => this.model.folder(key).get(),
        node: (key: RowKey) => this.model.node(key).get(),
        byActivity,
        rowHeight: this.metrics.rowHeight,
        pinned: this.model.pinnedCount,
        gapOf: this.#gapOf,
        scroller,
        listbox: element,
        element: (key: RowKey) => this.#elementOf(key),
        arrange: (arrangement: Arrangement | undefined) => {
          if (arrangement?.lifted) pressed = true
          this.#arranged.set(arrangement)
        },
        move: (moved: SidebarNeighbor, place: SidebarPlace) => {
          const into = place.folderId === undefined ? undefined : rowKey("folder", place.folderId)
          // Its first chat shows, also when it was closed on the last one.
          if (into && this.model.node(into).peek()?.expanded === undefined) this.model.setExpanded(into, true)
          return move(moved, this.model.hasFolders.peek() ? place : { ...place, keepsFolder: true })
        },
      }
      this.#endDrag = dragRow(host, key, event, grab)
    }
    const detachFiles = attachFileDrop(element, {
      keyAt: (target) => this.#keyFromTarget(target),
      takes: (key) => {
        const item = this.model.item(key).peek()
        return this.#callbacks.onFiles !== undefined && item !== undefined && !item.noAccess
      },
      openFolder: (key) => {
        if (this.model.folder(key).peek()) this.model.setExpanded(key, true)
      },
      over: (key) => this.#filesOver.set(key),
      // The chat first: the files wait in its composer.
      drop: (key, files) => {
        const item = this.model.item(key).peek()
        if (!item) return
        this.activate(key, "here", "pointer")
        this.#callbacks.onFiles?.(item, files)
      },
      clock: this.#clock,
    })
    let resting: RowKey | undefined
    const restOn = (key: RowKey | undefined) => {
      if (key === resting) return
      resting = key
      if (key === undefined) this.#warmTimer.stop()
      else this.#warmTimer.start(WARM_AFTER_MS, () => this.model.warm?.(key))
    }
    const onPointerOver = (event: PointerEvent) => {
      if (event.pointerType !== "touch") restOn(this.#keyFromTarget(event.target))
    }
    const onPointerMove = (event: PointerEvent) => {
      if (event.pointerType !== "touch" && this.#contextKey.peek() === undefined) this.model.holdOrder()
    }
    const onPointerLeave = () => {
      restOn(undefined)
      // It may only have gone to the row's menu.
      if (this.#contextKey.peek() === undefined) this.model.settleOrder()
    }
    const onFocusIn = (event: FocusEvent) => {
      const key = this.#keyFromTarget(event.target)
      if (key !== undefined) {
        this.#focusHint = this.#indexOf(key)
        batch(() => {
          this.#focused.set(key)
          this.#hasFocus.set(true)
        })
        return
      }
      // Focus landed on the list itself (a click between rows): move it to the current row.
      if (event.target === element && this.currentKey.peek() !== undefined) this.focus()
      else this.#hasFocus.set(true)
    }
    const onFocusOut = (event: FocusEvent) => {
      const next = event.relatedTarget
      if (next instanceof Node && element.contains(next)) return
      this.#typeahead.reset()
      this.#hasFocus.set(false)
    }
    element.addEventListener("keydown", onKeyDown)
    element.addEventListener("click", onClick)
    element.addEventListener("auxclick", onClick)
    element.addEventListener("mousedown", onMouseDown)
    element.addEventListener("pointerdown", onPointerDown)
    element.addEventListener("pointerover", onPointerOver)
    element.addEventListener("pointermove", onPointerMove)
    element.addEventListener("pointerleave", onPointerLeave)
    element.addEventListener("focusin", onFocusIn)
    element.addEventListener("focusout", onFocusOut)
    return () => {
      stopHeight()
      element.removeEventListener("keydown", onKeyDown)
      element.removeEventListener("click", onClick)
      element.removeEventListener("auxclick", onClick)
      element.removeEventListener("mousedown", onMouseDown)
      element.removeEventListener("pointerdown", onPointerDown)
      this.#endDrag?.()
      detachFiles()
      restOn(undefined)
      element.removeEventListener("pointerover", onPointerOver)
      element.removeEventListener("pointermove", onPointerMove)
      element.removeEventListener("pointerleave", onPointerLeave)
      element.removeEventListener("focusin", onFocusIn)
      element.removeEventListener("focusout", onFocusOut)
      if (this.#listbox === element) this.#listbox = null
    }
  }

  #onPointerActivate(event: MouseEvent): void {
    if (event.defaultPrevented) return
    const key = this.#keyFromTarget(event.target)
    if (key === undefined) return
    const intent = pointerOpenIntent(event, this.os, this.#callbacks.openIntent)
    if (intent === undefined) return
    if (intent !== "here") event.preventDefault()
    this.activate(key, intent, "pointer")
  }

  #keyFromTarget(target: EventTarget | null): RowKey | undefined {
    let node = target instanceof Element ? target : null
    while (node && node !== this.#listbox) {
      const slot = this.#slotOfElement.get(node)
      if (slot !== undefined) return this.slotKeys.peek()[slot]
      node = node.parentElement
    }
    return undefined
  }

  #shouldOpenMenu(event: Event): boolean {
    const key = this.#keyFromTarget(event.target)
    return key !== undefined && this.targetMenu(key)
  }

  #menuEntries(): MenuEntry[] {
    const key = this.#contextKey.get()
    return key === undefined ? [] : toMenuEntries(this.#actionsFor(key))
  }

  /** The menu of a row. Follows what the row shows, and nothing the caller reads. */
  #actionsFor(key: RowKey): readonly SidebarAction[] {
    const { actions, folderActions } = this.#callbacks
    const [item, folder] = [this.model.item(key).get(), this.model.folder(key).get()]
    return untracked(() => (folder ? folderActions?.(folder) : item && actions?.(item))) ?? []
  }
}
