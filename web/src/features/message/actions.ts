/**
 * Row actions: the hover and focus quick actions and the context menu of the
 * message list, both driven by one list of actions per row that the caller
 * supplies (the command registry, later). Framework-free.
 *
 * One controller serves a whole list. It tracks which row is hovered or holds
 * focus by delegated events on the list element, exposes a per-row "active"
 * signal (so a hover change re-renders the two rows involved and nothing
 * else), and owns the single context menu.
 * Mac: `MessageQuickActionsView` is one list-owned accessory;
 * `MessageView.createMessageMenu` builds the menu per message.
 */

import type { MessageRowId } from "@inline/core-protocol"
import { computed, type ReadSignal, signal } from "@inline/reactive"
import { ContextMenuController, detectPlatform, type MenuEntry, type Part, type Rect } from "@inline/ui"
import { ACK_PILL_ATTRIBUTE } from "./acks"
import { MenuReactions, type MenuReactionsOptions } from "../emoji/menu-reactions"
import { emojiClicks } from "./emoji-click"
import { SwipeReply } from "./swipe-reply"
import { isOnWords } from "./word-at"

/** Icons the row views know how to draw. */
export type MessageActionIcon =
  | "reply"
  | "replyInThread"
  | "react"
  | "copy"
  | "copyLink"
  | "edit"
  | "delete"
  | "resend"
  | "forward"
  | "pin"
  | "select"
  | "more"

export type MessageActionInvocation = {
  readonly rowId: MessageRowId
  /** Where the action was chosen. */
  readonly via: "quick" | "menu"
  /** The control's rectangle, for anchoring a picker (quick actions only). */
  readonly anchor?: Rect
  /** The control itself, so its next click can close what it opened (quick actions only). */
  readonly button?: Element
}

export type MessageAction = {
  /** Unique within one row's list. */
  readonly id: string
  readonly label: string
  readonly icon?: MessageActionIcon
  /** Shortcut hint shown in the menu, for example "⌘C". Matching is the command registry's job. */
  readonly shortcut?: string
  /** `aria-keyshortcuts` for it ("Meta+C"); derived from `shortcut` when omitted. */
  readonly keyshortcuts?: string
  readonly enabled: boolean
  readonly destructive?: boolean
  /** Also shown as a quick action on hover and focus, in list order. */
  readonly quick?: boolean
  /** Actions of different groups are separated in the menu. */
  readonly group?: string
  readonly run: (invocation: MessageActionInvocation) => void
}

/**
 * The actions for a row, in menu order. Called while the menu is built (inside
 * a computed: signals it reads are tracked) and when a row becomes active.
 */
export type MessageActionsSource = (rowId: MessageRowId) => readonly MessageAction[]

/** The attribute every message row carries, naming its row ID. */
export const MESSAGE_ROW_ATTRIBUTE = "data-message-row"

/** Menu entries for a row's actions: separators between groups, disabled entries kept. */
export const menuEntries = (actions: readonly MessageAction[], rowId: MessageRowId): MenuEntry[] => {
  const entries: MenuEntry[] = []
  let group: string | undefined
  for (const [index, action] of actions.entries()) {
    if (index > 0 && action.group !== group) entries.push({ type: "separator", id: `separator-${index}` })
    group = action.group
    entries.push({
      type: "item",
      id: action.id,
      label: action.label,
      disabled: !action.enabled,
      ...(action.shortcut ? { shortcut: action.shortcut } : {}),
      ...(action.keyshortcuts ? { keyshortcuts: action.keyshortcuts } : {}),
      ...(action.destructive ? { destructive: true } : {}),
      onSelect: () => action.run({ rowId, via: "menu" }),
    })
  }
  return entries
}

/** The quick actions of a row, in order. */
export const quickActions = (actions: readonly MessageAction[]): readonly MessageAction[] =>
  actions.filter((action) => action.quick === true)

export type MessageActionsOptions = {
  readonly actionsFor: MessageActionsSource
  /** The quick reactions at the top of a row's own menu. They take the place of its Add Reaction ("react"). */
  readonly quickReactions?: MenuReactionsOptions<MessageRowId>
  /** What is known of a row, in small lines at the end of its own menu: when it was edited. */
  readonly notes?: (rowId: MessageRowId) => readonly string[]
  /** What the menu shows on one of a row's reaction chips instead: who reacted. Empty for the row's own menu. */
  readonly reactionEntries?: (rowId: MessageRowId, emoji: string) => readonly MenuEntry[]
  /** The same on the pill of those who acked. */
  readonly ackEntries?: (rowId: MessageRowId) => readonly MenuEntry[]
  /** What the menu shows on one of a row's link previews instead: what to do with the link. Empty for the row's own menu. */
  readonly previewEntries?: (rowId: MessageRowId, key: string) => readonly MenuEntry[]
  /** The pointer or focus is on one of a row's link previews: what its menu needs can be asked for. */
  readonly onPreviewNear?: (rowId: MessageRowId) => void
  /** An emoji in a message's text was clicked. */
  readonly onEmojiClick?: (rowId: MessageRowId, emoji: string) => void
  /** The way a finger moves a message to reply to it: 1 to the right, -1 to the left. Without it a swipe does nothing. */
  readonly swipeToReply?: () => 1 | -1
  /** Accessible name of the context menu. Default "Message actions". */
  readonly label?: string
  readonly document?: Document
}

/** The attribute a quick action button carries, naming its action ID. */
export const QUICK_ACTION_ATTRIBUTE = "data-quick-action"

/** The attribute a reaction chip carries, naming its emoji. */
export const REACTION_CHIP_ATTRIBUTE = "data-reaction-chip"

/** The attribute a link preview's card carries, naming its key (`UrlPreviewModel.key`). */
export const LINK_PREVIEW_ATTRIBUTE = "data-link-preview"

/** Where a reaction picker for a row is anchored. */
export type ReactionPickerAnchor = { readonly rowId: MessageRowId; readonly rect: Rect }

const ACTIVE_CACHE_LIMIT = 2048

const rowIdOf = (target: EventTarget | null): MessageRowId | null => {
  if (!target || typeof (target as Element).closest !== "function") return null
  const row = (target as Element).closest(`[${MESSAGE_ROW_ATTRIBUTE}]`)
  return row?.getAttribute(MESSAGE_ROW_ATTRIBUTE) ?? null
}

/** What the element nearest around the target with this attribute says in it. */
const namedBy = (target: EventTarget | null, attribute: string): string | null => {
  if (!target || typeof (target as Element).closest !== "function") return null
  return (target as Element).closest(`[${attribute}]`)?.getAttribute(attribute) ?? null
}

/** What of a row has a menu of its own: a reaction chip, a link preview, the pill of those who acked. */
type MenuPart = { readonly kind: "reaction"; readonly emoji: string } | { readonly kind: "preview"; readonly key: string } | { readonly kind: "acks" }

const partOf = (target: EventTarget | null): MenuPart | null => {
  const emoji = namedBy(target, REACTION_CHIP_ATTRIBUTE)
  if (emoji !== null) return { kind: "reaction", emoji }
  const key = namedBy(target, LINK_PREVIEW_ATTRIBUTE)
  if (key !== null) return { kind: "preview", key }
  return namedBy(target, ACK_PILL_ATTRIBUTE) === null ? null : { kind: "acks" }
}

/** What has a use for its own clicks, and code, where a double click selects. */
const OWN_CLICKS =
  'a, button, input, textarea, select, summary, label, audio, video, pre, code, [role="button"], [role="link"], [role="slider"], [contenteditable]:not([contenteditable="false"]), [data-timeline-pin]'

/** Keyboard focus only: a click that focuses something must not pin a row's quick actions. */
const isFocusVisible = (target: EventTarget | null): boolean => {
  if (!target || typeof (target as Element).matches !== "function") return false
  try {
    return (target as Element).matches(":focus-visible")
  } catch {
    return true
  }
}

/** Links keep the browser's menu (open in new tab, copy link), save a preview's card, which has its own; so do fields. */
const isLinkOrEditable = (target: EventTarget | null): boolean => {
  if (!target || typeof (target as Element).closest !== "function" || namedBy(target, LINK_PREVIEW_ATTRIBUTE) !== null) return false
  return (target as Element).closest('a[href], input, textarea, [contenteditable=""], [contenteditable="true"]') !== null
}

/** The press that asks for a context menu: the secondary button, or Control-click on a Mac. */
const isMenuPress = (event: MouseEvent): boolean =>
  event.button === 2 || (event.button === 0 && event.ctrlKey && detectPlatform() === "mac")

/**
 * Where a message's bubble is. Without one, blocks and right-to-left text take
 * the whole width ("wide"), so it is only as wide as its first words there.
 */
const bubbleRect = (bubble: Element): Rect => {
  const rect = bubble.getBoundingClientRect()
  if (bubble.getAttribute("data-message-bubble") !== "wide") return rect
  const texts = bubble.ownerDocument.createTreeWalker(bubble, NodeFilter.SHOW_TEXT)
  while (texts.nextNode()) {
    if (!texts.currentNode.textContent?.trim()) continue
    const range = bubble.ownerDocument.createRange()
    range.selectNodeContents(texts.currentNode)
    const words = range.getBoundingClientRect()
    return { x: words.x, y: rect.y, width: words.width, height: rect.height }
  }
  return rect
}

export class MessageActionsController {
  readonly #options: MessageActionsOptions
  readonly #hovered = signal<MessageRowId | null>(null)
  readonly #focused = signal<MessageRowId | null>(null)
  readonly #menuRow = signal<MessageRowId | null>(null)
  /** The part of that row the menu is open for. */
  readonly #menuPart = signal<MenuPart | null>(null)
  readonly #picker = signal<ReactionPickerAnchor | null>(null)
  readonly #selecting = signal(false)
  readonly #active = new Map<MessageRowId, ReadSignal<boolean>>()
  #listElement: HTMLElement | null = null
  /** The kind of pointer that pressed last: a double click does not say. */
  readonly #pressedWith = signal("mouse")

  /** The row whose context menu is open. */
  readonly menuRowId: ReadSignal<MessageRowId | null> = this.#menuRow
  /** The hovered row. */
  readonly hoveredRowId: ReadSignal<MessageRowId | null> = this.#hovered
  /** The row that holds focus. */
  readonly focusedRowId: ReadSignal<MessageRowId | null> = this.#focused
  /** The reaction picker's anchor while one is open for a row (`setPickerAnchor`). */
  readonly pickerAnchor: ReadSignal<ReactionPickerAnchor | null> = this.#picker
  /** The shared row menu. */
  readonly contextMenu: ContextMenuController
  /** A finger moving a message to reply to it. */
  readonly swipe: SwipeReply | undefined
  readonly #menuReactions: MenuReactions<MessageRowId> | undefined
  /** What the open menu shows on a part of the row that has its own. */
  readonly #ownEntries: ReadSignal<readonly MenuEntry[]>
  /** The quick reactions above the open menu's items, when it is a message's own menu and it can be reacted to. */
  readonly menuReactions: ReadSignal<MenuReactions<MessageRowId> | undefined>

  constructor(options: MessageActionsOptions) {
    this.#options = options
    const { quickReactions } = options
    this.#menuReactions = quickReactions && new MenuReactions(quickReactions, () => this.contextMenu.menu.close())
    this.#ownEntries = computed(() => {
      const rowId = this.#menuRow.get()
      const part = this.#menuPart.get()
      if (rowId === null || part === null) return []
      if (part.kind === "reaction") return options.reactionEntries?.(rowId, part.emoji) ?? []
      if (part.kind === "preview") return options.previewEntries?.(rowId, part.key) ?? []
      return options.ackEntries?.(rowId) ?? []
    })
    this.menuReactions = computed(() => {
      const rowId = this.#menuRow.get()
      if (rowId === null || !this.#menuReactions || this.#ownEntries.get().length > 0) return undefined
      return options.actionsFor(rowId).some((action) => action.id === "react" && action.enabled) ? this.#menuReactions : undefined
    })
    const { swipeToReply } = options
    this.swipe =
      swipeToReply &&
      new SwipeReply({
        direction: swipeToReply,
        reply: (rowId) => {
          // A long press took the finger, or its presses select.
          if (this.contextMenu.menu.isOpen.peek() || this.#selecting.peek()) return undefined
          const action = options.actionsFor(rowId).find(({ id }) => id === "reply")
          return action?.enabled ? () => action.run({ rowId, via: "quick" }) : undefined
        },
      })
    this.contextMenu = new ContextMenuController({
      label: options.label ?? "Message actions",
      header: { focus: () => this.menuReactions.peek()?.focus() ?? false },
      ...(options.document ? { document: options.document } : {}),
      items: () => {
        const rowId = this.#menuRow.get()
        if (rowId === null) return []
        const own = this.#ownEntries.get()
        if (own.length > 0) return own
        const actions = options.actionsFor(rowId)
        const notes = options.notes?.(rowId) ?? []
        return [
          ...menuEntries(this.menuReactions.get() ? actions.filter((action) => action.id !== "react") : actions, rowId),
          ...notes.map((label, index) => ({ type: "note" as const, id: `note-${index}`, label })),
        ]
      },
      shouldOpen: (event) => {
        if (isLinkOrEditable(event.target)) return false
        const rowId = rowIdOf(event.target)
        if (rowId === null) return false
        if (options.actionsFor(rowId).length === 0) return false
        this.#setMenu(rowId, partOf(event.target))
        return true
      },
      touchAnchor: (target) => {
        const bubble = this.#menuPart.peek() === null && target.closest(`[${MESSAGE_ROW_ATTRIBUTE}]`)?.querySelector("[data-message-bubble]")
        return bubble ? bubbleRect(bubble) : null
      },
      onOpenChange: (open) => {
        if (!open) this.#menuRow.set(null)
      },
    })
  }

  /** The actions for a row. */
  actionsFor(rowId: MessageRowId): readonly MessageAction[] {
    return this.#options.actionsFor(rowId)
  }

  /**
   * True while the row is hovered, holds focus, or has its menu open (not by
   * a finger, which has no use for the bar of quick actions), but not while
   * messages are being selected: a click only selects then. Cached
   * per row; the cache is dropped wholesale past a bound, and rows simply get
   * a fresh signal on their next render.
   */
  isActive(rowId: MessageRowId): ReadSignal<boolean> {
    let active = this.#active.get(rowId)
    if (!active) {
      if (this.#active.size >= ACTIVE_CACHE_LIMIT) this.#active.clear()
      active = computed(
        () =>
          !this.#selecting.get() &&
          (this.#hovered.get() === rowId ||
            this.#focused.get() === rowId ||
            (this.#pressedWith.get() !== "touch" && (this.#menuRow.get() === rowId || this.#picker.get()?.rowId === rowId))),
      )
      this.#active.set(rowId, active)
    }
    return active
  }

  /** Messages are being selected in this list (`MessageSelection`). */
  setSelecting(selecting: boolean): void {
    this.#selecting.set(selecting)
  }

  setHovered(rowId: MessageRowId | null): void {
    this.#hovered.set(rowId)
  }

  setFocused(rowId: MessageRowId | null): void {
    this.#focused.set(rowId)
  }

  /** Open the row's menu at a rectangle. From a `button` (the "more" quick action), its next click closes it. */
  openMenu(rowId: MessageRowId, anchor: Rect, options: { keyboard?: boolean; button?: Element } = {}): void {
    const { menu } = this.contextMenu
    if (options.button && menu.isOpenFrom(options.button)) return menu.close()
    if (this.#options.actionsFor(rowId).length === 0) return
    menu.close({ restoreFocus: false })
    this.#setMenu(rowId, null)
    this.contextMenu.openAt(anchor, { keyboard: options.keyboard ?? false, button: options.button ?? null })
  }

  /** What the menu opens for. */
  #setMenu(rowId: MessageRowId, part: MenuPart | null): void {
    this.#menuPart.set(part)
    this.#menuRow.set(rowId)
    // Also when they do not show yet: a message being sent, or a reaction's own menu whose reaction goes, gets them while open.
    this.#menuReactions?.prepare(rowId)
  }

  /**
   * A reaction picker is open for `rowId` at `rect` (or closed: null). While
   * it is, the row stays active, so its quick actions (the picker's anchor)
   * stay on screen when the pointer moves into the picker. The app calls it
   * when it opens and closes the picker.
   */
  setPickerAnchor(rowId: MessageRowId | null, rect?: Rect): void {
    this.#picker.set(rowId === null ? null : { rowId, rect: rect ?? this.reactionAnchor(rowId) ?? { x: 0, y: 0, width: 0, height: 0 } })
  }

  /**
   * Where a reaction picker for `rowId` should point: the row's Add Reaction
   * quick action when it is on screen, else the row's bubble, else the row.
   * Null when the row is not rendered. For a picker opened from the menu or a
   * command (a quick action passes its own rectangle in `run`).
   */
  reactionAnchor(rowId: MessageRowId, actionId = "react"): Rect | null {
    const row = this.#rowElement(rowId)
    if (!row) return null
    const button = this.reactionButton(rowId, actionId)
    const bubble = button ? null : row.querySelector("[data-message-bubble]")
    const rect = bubble ? bubbleRect(bubble) : (button ?? row).getBoundingClientRect()
    return { x: rect.x, y: rect.y, width: rect.width, height: rect.height }
  }

  /** The row's Add Reaction quick action while it is on screen: a picker standing at it is closed by its click. */
  reactionButton(rowId: MessageRowId, actionId = "react"): Element | null {
    const buttons = this.#rowElement(rowId)?.querySelectorAll(`[${QUICK_ACTION_ATTRIBUTE}]`) ?? []
    return Array.from(buttons).find((element) => element.getAttribute(QUICK_ACTION_ATTRIBUTE) === actionId) ?? null
  }

  #rowElement(rowId: MessageRowId): Element | undefined {
    const rows = this.#listElement?.querySelectorAll(`[${MESSAGE_ROW_ATTRIBUTE}]`) ?? []
    return Array.from(rows).find((element) => element.getAttribute(MESSAGE_ROW_ATTRIBUTE) === rowId)
  }

  /** Run a quick action with the control's rectangle as its anchor, and the control. */
  runQuick(rowId: MessageRowId, action: MessageAction, anchor?: Rect, button?: Element): void {
    if (!action.enabled) return
    action.run({ rowId, via: "quick", ...(anchor ? { anchor } : {}), ...(button ? { button } : {}) })
  }

  /**
   * What a double click here does: acks the message, or takes the Ack back
   * (Mac `MessageGestureAction.defaultDoubleClick`). Nothing on words, where
   * it selects one (a finger's does not), on what has clicks of its own, and
   * while messages are being selected.
   */
  #ackAt(event: MouseEvent): (() => void) | undefined {
    if (event.button !== 0 || event.shiftKey || event.metaKey || event.ctrlKey || event.altKey || this.#selecting.peek()) return undefined
    const target = event.target as Element
    const rowId = rowIdOf(target)
    if (rowId === null || target.closest(OWN_CLICKS)) return undefined
    if (this.#pressedWith.peek() !== "touch" && isOnWords(target.ownerDocument, event.clientX, event.clientY)) return undefined
    const action = this.actionsFor(rowId).find(({ id }) => id === "ack")
    return action?.enabled ? () => action.run({ rowId, via: "quick" }) : undefined
  }

  /**
   * Attach to the list element (any ancestor of the rows): delegated hover and
   * focus tracking, secondary click for the context menu, and clicks on emoji.
   */
  readonly list: Part = {
    attach: (element) => {
      const nearPreview = (target: EventTarget | null) => {
        const rowId = namedBy(target, LINK_PREVIEW_ATTRIBUTE) === null ? null : rowIdOf(target)
        if (rowId !== null) this.#options.onPreviewNear?.(rowId)
      }
      const onPointerOver = (event: PointerEvent) => {
        nearPreview(event.target)
        if (event.pointerType === "touch") return
        this.#hovered.set(rowIdOf(event.target))
      }
      const onPointerLeave = () => this.#hovered.set(null)
      const onPointerDown = (event: PointerEvent) => {
        this.#pressedWith.set(event.pointerType)
      }
      element.addEventListener("pointerdown", onPointerDown)
      const onFocusIn = (event: FocusEvent) => {
        nearPreview(event.target)
        this.#focused.set(isFocusVisible(event.target) ? rowIdOf(event.target) : null)
      }
      const onFocusOut = (event: FocusEvent) => {
        const next = event.relatedTarget
        if (next instanceof Node && element.contains(next)) return
        this.#focused.set(null)
      }
      element.addEventListener("pointerover", onPointerOver)
      element.addEventListener("pointerleave", onPointerLeave)
      // A press for the menu leaves focus where it is (the composer, with its caret), so the menu
      // gives focus back there. Other presses keep their default: dragging selects text.
      const onMouseDown = (event: MouseEvent) => {
        if (isMenuPress(event) && !isLinkOrEditable(event.target) && rowIdOf(event.target) !== null) event.preventDefault()
        // The browser would select the word nearest to a double click that is not on words.
        else if (event.detail > 1 && this.#ackAt(event)) event.preventDefault()
      }
      element.addEventListener("mousedown", onMouseDown)
      const onDoubleClick = (event: MouseEvent) => this.#ackAt(event)?.()
      element.addEventListener("dblclick", onDoubleClick)
      element.addEventListener("focusin", onFocusIn)
      element.addEventListener("focusout", onFocusOut)
      const detachMenu = this.contextMenu.target.attach(element)
      const { onEmojiClick } = this.#options
      const detachEmoji = onEmojiClick ? emojiClicks(rowIdOf, onEmojiClick).attach(element) : undefined
      const detachSwipe = this.swipe?.attach(element)
      this.#listElement = element
      return () => {
        if (this.#listElement === element) this.#listElement = null
        detachMenu()
        element.removeEventListener("pointerdown", onPointerDown)
        detachEmoji?.()
        detachSwipe?.()
        element.removeEventListener("pointerover", onPointerOver)
        element.removeEventListener("pointerleave", onPointerLeave)
        element.removeEventListener("mousedown", onMouseDown)
        element.removeEventListener("dblclick", onDoubleClick)
        element.removeEventListener("focusin", onFocusIn)
        element.removeEventListener("focusout", onFocusOut)
        this.#hovered.set(null)
        this.#focused.set(null)
      }
    },
  }

  dispose(): void {
    this.contextMenu.dispose()
    this.#active.clear()
    this.#picker.set(null)
  }
}
