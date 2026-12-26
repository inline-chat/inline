/**
 * Message actions for a signed-in session: what only views can do for the
 * session's `SessionActions` (`@inline/view/features`, `session.actions`),
 * and the layers they open. The lists the menus show are the content chunk's
 * (`messageRowActions`; their Delete asks through the hook below).
 *
 * - `attach()` connects the hooks (`session.attachActions`): reply and edit
 *   go to the composer of the pane showing the message's chat (each chat
 *   composer registers itself), copy text and copy link go to the clipboard,
 *   Add Reaction… opens the reaction picker, refusals and uncertain outcomes
 *   become toasts in the tone the model gives them (`uncertain` is a warning
 *   that says "Not confirmed yet", `offline` says so; never "failed"), and a
 *   bot's answer becomes a toast.
 * - Delete asks first, on every path: the hooks include `confirmDelete`,
 *   which `SessionActions.delete` (the one function the row menu, the quick
 *   actions, the `message.delete` command (Mod+Backspace), the command bar
 *   and any later native menu all end in) calls before deleting a sent
 *   message. A message still sending is cancelled without asking (the
 *   Mac's Cancel); the session decides that, not this file.
 * - `ask(...)`: the same alert for anything else that confirms first (a bot
 *   button with a confirm step).
 * - What opens above the page (the alert, the reaction picker, the Forward
 *   picker) is `MessageLayers` (`message-layers.ts`), in a chunk of its own
 *   (`src/app/layers-chunk.ts`) warmed right after the first paint. What is
 *   asked before it is here waits for it and opens with it, the last of it
 *   if there were several; if it cannot load, the question is declined with
 *   a toast, and the next one loads it again. Nothing runs until the user
 *   answers, so a delete is never lost or done unasked.
 * - Two panes can show one chat: a message action acts in the pane it was
 *   used in, so composers, lists and selections are registered with theirs.
 *
 * Framework-free; the shell creates one per session with `createModel`.
 */

import type { ActionAnswer, MessageRow, MessageRowId } from "@inline/core-protocol"
import type { ChatID, MessageID } from "@inline/ids"
import { signal, type Dispose, type ReadSignal } from "@inline/reactive"
import type { Rect, ToastTone } from "@inline/ui"
import { toAppUrl, type Destination } from "@inline/view"
import type { UserID } from "@inline/ids"
import type { ActionHooks, ActionNotice, MessageTarget, SessionActions } from "@inline/view/features"
import { replaceRange, type DocState } from "@inline/composer"
import { albumTargets } from "./albums"
import type { MessageLayers } from "./message-layers"
import type { MessageSelection } from "./message-selection"

/** What reply and edit need from a chat's composer (`ComposerModel` fits). */
export type ActionComposer = {
  readonly composer: {
    setReply(target: { messageId: MessageID } | null): void
    startEdit(target: { messageId: MessageID }, content: { text: string; entities?: MessageRow["entities"] }): void
    /** Leave an edit in progress, restoring the draft it set aside. */
    cancelEdit?(): void
    /** Edit the document (Quote appends its lines). */
    apply?(fn: (state: DocState) => DocState): void
  }
  focus(): boolean
}

export type MessageActionsOptions = {
  readonly session: {
    readonly userId: UserID
    readonly actions: Pick<SessionActions, "target" | "toggleReaction"> &
      Partial<Pick<SessionActions, "forwardTo" | "deleteMany">>
    attachActions(hooks: ActionHooks): () => void
  }
  /** Write text to the clipboard. */
  readonly copyText: (text: string) => Promise<boolean> | void
  /** Show a toast. */
  readonly toast: (input: { id?: string; title: string; description?: string; tone?: ToastTone; duration?: number }) => void
  /** The page's origin for message links. Default the app's. */
  readonly origin?: string
  /** True while the page has a non-empty text selection (Copy Text then leaves Cmd/Ctrl+C to the browser). */
  readonly isTextSelected?: () => boolean
  /** Save a message's media to the device (Save Image, Save Video, Save Audio, Save File). */
  readonly saveMedia?: (target: MessageTarget) => void
  /** Put a message's photo on the clipboard, from the click. */
  readonly copyImage?: (target: MessageTarget) => void
  /** The text selected inside a message row, or undefined (Quote is offered only then). */
  readonly selectedTextIn?: (rowId: MessageRowId) => string | undefined
  /** The rectangle of a message row on screen, to anchor the picker when the menu (not a button) opened it. */
  readonly rowRect?: (rowId: MessageRowId) => Rect | null
  /** Makes what opens above the page, on first need or when warmed (the layers chunk's `MessageLayers`). Without it nothing opens. */
  readonly layers?: MessageLayersFactory
  /** The picker was asked for (the app starts loading the emoji picker then, if it has not yet). */
  readonly onOpenPicker?: () => void
  /** Go somewhere (Reply in Thread, Open in New Tab). Without it the actions are left out. */
  readonly open?: ActionHooks["open"]
  /** Show where a thread's title is edited (Rename Thread). Without it the action is left out. */
  readonly renameThread?: ActionHooks["renameThread"]
}

/** What the layers need from the session and from the lists on screen. */
export type MessageLayersHost = {
  readonly actions: MessageActionsOptions["session"]["actions"]
  readonly toast: MessageActionsOptions["toast"]
  readonly rowRect?: MessageActionsOptions["rowRect"]
  /** The chat's list, in the pane used last. */
  anchorsFor(chatId: ChatID): PickerAnchors | undefined
}

export type MessageLayersFactory = (host: MessageLayersHost) => MessageLayers | Promise<MessageLayers>

/** Said when the layers' code could not load (offline on a first visit). */
export const layersUnavailableText = {
  title: "Couldn't open that",
  description: "Check your connection and try again.",
} as const

/**
 * A chat list's row actions, for the reaction picker's anchor
 * (`MessageActionsController` fits): while the picker is open for a row
 * that row stays active, so its capsule (the picker's anchor) stays on
 * screen; a picker opened from the menu or a command points at the row's
 * Add Reaction button, else its bubble.
 */
export type PickerAnchors = {
  setPickerAnchor(rowId: MessageRowId | null, rect?: Rect): void
  reactionAnchor(rowId: MessageRowId): Rect | null
  /** The row's Add Reaction button, when that is where `reactionAnchor` points. */
  reactionButton?(rowId: MessageRowId): Element | null
}

/** Something waiting for the user's answer in the confirmation alert. */
export type ConfirmRequest = {
  readonly title: string
  readonly description?: string
  /**
   * A line under the description in the app's own words: what a bot button
   * really does ("Opens example.com"), which the bot's title and text may
   * not say (`buttonDisclosure`).
   */
  readonly detail?: string
  readonly confirmLabel: string
  /** Draw the confirm button as destructive. */
  readonly destructive?: boolean
  readonly run: () => void
  /** Called when the user declines (Cancel, Escape). */
  readonly cancel?: () => void
  /** Set for a message delete. */
  readonly target?: MessageTarget
}

/** Asked before the layers were here. */
type Asked = { readonly open: (layers: MessageLayers) => void; readonly decline?: (() => void) | undefined }

export class MessageActions {
  readonly #layers = signal<MessageLayers | undefined>(undefined)
  /** What opens above the page, once made (`loadLayers`). The shell renders it from then on. */
  readonly layers: ReadSignal<MessageLayers | undefined> = this.#layers

  readonly #options: MessageActionsOptions
  readonly #composers = new Map<ChatID, ActionComposer[]>()
  readonly #anchors = new Map<ChatID, PickerAnchors[]>()
  #layersLoad: Promise<MessageLayers | undefined> | undefined
  #asked: Asked | undefined
  #detach: Dispose | undefined
  #disposed = false

  constructor(options: MessageActionsOptions) {
    this.#options = options
  }

  /** Forward one message or several of one chat. `after` runs once they are sent on. */
  startForward(targets: readonly MessageTarget[], after?: () => void): void {
    if (targets.length > 0) this.#open((layers) => layers.startForward(targets, after))
  }

  /** Delete several messages after one confirmation. `after` runs when confirmed. */
  deleteMany(targets: readonly MessageTarget[], after?: () => void): void {
    if (targets.length > 0) this.#open((layers) => layers.deleteMany(targets, after))
  }

  /** Ask in the confirmation alert; `run` on confirm, `cancel` otherwise. */
  ask(request: ConfirmRequest): void {
    this.#open((layers) => layers.ask(request), request.cancel)
  }

  readonly #selections = new Map<ChatID, MessageSelection[]>()
  /** The pane each selection, composer and list belongs to: a message action acts in the pane it was used in. */
  readonly #paneOf = new WeakMap<object, string>()

  /** The pane the menu was used in: the one touched last (two panes can show one chat). */
  #touchedSelection(chatId: ChatID): MessageSelection | undefined {
    return this.#selections
      .get(chatId)
      ?.reduce<MessageSelection | undefined>((best, each) => (!best || each.touchedAt >= best.touchedAt ? each : best), undefined)
  }

  /** With one chat in two panes, what belongs to the pane last touched; without panes, the newest. */
  #inTouchedPane<Part extends object>(chatId: ChatID, parts: readonly Part[] | undefined): Part | undefined {
    const touched = this.#touchedSelection(chatId)
    const pane = touched && touched.touchedAt > 0 ? this.#paneOf.get(touched) : undefined
    return (pane === undefined ? undefined : parts?.find((each) => this.#paneOf.get(each) === pane)) ?? parts?.at(-1)
  }

  /** A part belongs to its chat, and to its pane, until the returned function runs. */
  #register<Part extends object>(parts: Map<ChatID, Part[]>, chatId: ChatID, part: Part, paneId: string | undefined): Dispose {
    if (paneId !== undefined) this.#paneOf.set(part, paneId)
    parts.set(chatId, [...(parts.get(chatId) ?? []), part])
    return () => {
      const rest = parts.get(chatId)?.filter((each) => each !== part) ?? []
      if (rest.length > 0) parts.set(chatId, rest)
      else parts.delete(chatId)
    }
  }

  /** Select in a message's menu reaches this list's selection while it shows the chat. */
  registerSelection(chatId: ChatID, selection: MessageSelection, paneId?: string): Dispose {
    return this.#register(this.#selections, chatId, selection, paneId)
  }

  /**
   * Make the layers (loading their code first in the app). The shell calls it
   * on the idle lane after the first paint; asking earlier calls it too.
   * Resolves to undefined if it could not (and a later call tries again).
   */
  loadLayers(): Promise<MessageLayers | undefined> {
    const ready = this.#layers.peek()
    if (ready) return Promise.resolve(ready)
    const factory = this.#options.layers
    if (!factory || this.#disposed) return Promise.resolve(undefined)
    if (this.#layersLoad) return this.#layersLoad
    const install = (layers: MessageLayers): MessageLayers | undefined => {
      if (this.#disposed) return undefined
      this.#layers.set(layers)
      return layers
    }
    let made: MessageLayers | Promise<MessageLayers>
    try {
      made = factory({
        actions: this.#options.session.actions,
        toast: this.#options.toast,
        rowRect: this.#options.rowRect,
        anchorsFor: (chatId) => this.#inTouchedPane(chatId, this.#anchors.get(chatId)),
      })
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)))
    }
    if (!isPromise(made)) return Promise.resolve(install(made))
    const load = made.then(install, (error: unknown) => {
      this.#layersLoad = undefined
      throw error
    })
    this.#layersLoad = load
    return load
  }

  /** Open a layer: now if they are made, else when they are, unless something else was asked by then. */
  #open(open: Asked["open"], decline?: Asked["decline"]): void {
    const load = this.loadLayers()
    // Made already, or just now by a synchronous factory.
    const ready = this.#layers.peek()
    if (ready) return open(ready)
    this.#asked?.decline?.()
    const asked = { open, decline }
    this.#asked = asked
    const take = () => {
      if (this.#asked !== asked) return false
      this.#asked = undefined
      return true
    }
    load.then(
      (layers) => {
        if (take() && layers) open(layers)
      },
      () => {
        if (!take()) return
        decline?.()
        this.#options.toast({ id: "message-layers", ...layersUnavailableText, tone: "error" })
      },
    )
  }

  /** Connect the session's action hooks, the delete confirmation among them. Returns the function that disconnects them. */
  attach(): Dispose {
    this.#detach?.()
    const detach = this.#options.session.attachActions(this.hooks())
    this.#detach = detach
    return () => {
      detach()
      if (this.#detach === detach) this.#detach = undefined
    }
  }

  /** The hooks `session.attachActions` takes. */
  hooks(): ActionHooks {
    const options = this.#options
    return {
      // Reply and Quote leave an edit in progress first (its draft comes back),
      // as Telegram does: a reply never lands inside the message being edited.
      reply: (target) =>
        this.#withComposer(target, (composer, messageId) => {
          composer.composer.cancelEdit?.()
          composer.composer.setReply({ messageId })
        }),
      edit: (target) =>
        this.#withComposer(target, (composer, messageId) =>
          composer.composer.startEdit(
            { messageId },
            { text: target.row.text, ...(target.row.entities ? { entities: target.row.entities } : {}) },
          ),
        ),
      ...(options.selectedTextIn
        ? {
            selectedText: (target: MessageTarget) => options.selectedTextIn?.(target.rowId)?.trim() || undefined,
            quote: (target: MessageTarget, markdown: string) =>
              this.#withComposer(target, (composer, messageId) => {
                composer.composer.cancelEdit?.()
                composer.composer.setReply({ messageId })
                composer.composer.apply?.((state) => appendQuote(state, markdown))
              }),
          }
        : {}),
      ...(options.saveMedia ? { saveMedia: options.saveMedia } : {}),
      ...(options.copyImage ? { copyImage: options.copyImage } : {}),
      copyText: (text) => void options.copyText(text),
      copyLink: (destination: Destination) =>
        void Promise.resolve(options.copyText(toAppUrl(destination, options.origin ?? "https://app.inline.chat"))).then((copied) =>
          options.toast(
            copied === false
              ? { id: "copied-link", title: "Failed to copy message link", tone: "error", duration: 3000 }
              : { id: "copied-link", title: "Copied message link", tone: "success", duration: 3000 },
          ),
        ),
      openReactionPicker: (target, anchor, button) => {
        options.onOpenPicker?.()
        this.#open((layers) => layers.openPicker(target, isRect(anchor) ? anchor : undefined, isElement(button) ? button : undefined))
      },
      notify: (notice: ActionNotice) =>
        options.toast({ id: `action:${notice.kind}`, title: notice.title, description: notice.text, tone: notice.tone }),
      answer: (answer: ActionAnswer) =>
        options.toast(
          answer.kind === "alert" && answer.title
            ? { title: answer.title, description: answer.text, tone: "neutral" }
            : { title: answer.text, tone: "neutral" },
        ),
      ...(options.session.actions.forwardTo ? { forward: (target: MessageTarget) => this.startForward(albumTargets(target, options.session.actions)) } : {}),
      select: (target: MessageTarget) => {
        const selection = this.#touchedSelection(target.chatId)
        for (const member of albumTargets(target, options.session.actions)) selection?.begin(member.rowId)
      },
      ...(options.open ? { open: options.open } : {}),
      ...(options.renameThread ? { renameThread: options.renameThread } : {}),
      // Every delete of a sent message asks first (`SessionActions.delete` calls this; a sending one is cancelled at once).
      confirmDelete: (target, proceed) => this.#open((layers) => layers.confirmDelete(target, proceed)),
      ...(options.isTextSelected ? { isTextSelected: options.isTextSelected } : {}),
    }
  }

  /** A chat's list, while a pane shows it: where its pickers point. */
  registerPickerAnchors(chatId: ChatID, anchors: PickerAnchors, paneId?: string): Dispose {
    const unregister = this.#register(this.#anchors, chatId, anchors, paneId)
    return () => {
      this.#layers.peek()?.leave(anchors)
      unregister()
    }
  }

  /** A reaction chip on a row: add or remove the viewer's reaction. */
  toggleReaction(rowId: MessageRowId, emoji: string): void {
    const target = this.#options.session.actions.target(rowId)
    if (target) this.#options.session.actions.toggleReaction(target, emoji)
  }

  /** A chat's composer, while its pane shows it. */
  registerComposer(chatId: ChatID, composer: ActionComposer, paneId?: string): Dispose {
    return this.#register(this.#composers, chatId, composer, paneId)
  }

  dispose(): void {
    this.#disposed = true
    this.#detach?.()
    this.#detach = undefined
    this.#asked = undefined
    this.#layers.peek()?.dispose()
    this.#composers.clear()
    this.#anchors.clear()
  }

  #withComposer(target: MessageTarget, act: (composer: ActionComposer, messageId: MessageID) => void): void {
    const composer = this.#inTouchedPane(target.chatId, this.#composers.get(target.chatId))
    if (!composer || target.messageId === undefined) return
    act(composer, target.messageId)
    composer.focus()
  }
}

const isPromise = <T>(value: T | Promise<T>): value is Promise<T> =>
  typeof (value as Promise<T> | undefined)?.then === "function"

/** False without a DOM (a test in Node). */
const isElement = (value: unknown): value is Element => typeof Element !== "undefined" && value instanceof Element

const isRect = (value: unknown): value is Rect =>
  typeof value === "object" &&
  value !== null &&
  typeof (value as Rect).x === "number" &&
  typeof (value as Rect).y === "number" &&
  typeof (value as Rect).width === "number" &&
  typeof (value as Rect).height === "number"

/**
 * Quote lines go after everything typed, replacing trailing blank space,
 * with a blank line before them so each quote stays its own block; the
 * caret ends after them (Mac `MessageMarkdown.quoteInsertion`).
 */
export const appendQuote = (state: DocState, markdown: string): DocState => {
  const text = state.text
  const end = text.trimEnd().length
  return replaceRange(state, { from: end, to: text.length }, { text: end === 0 ? markdown : `\n\n${markdown}` }, { inheritMarks: false })
}

/** Where a message's row is, by its row ID (`data-message-row`). */
export const messageRowRect = (doc: Document, rowId: MessageRowId): Rect | null => {
  const element = doc.querySelector(`[data-message-row="${CSS.escape(rowId)}"]`)
  if (!element) return null
  const r = element.getBoundingClientRect()
  return { x: r.left, y: r.top, width: r.width, height: r.height }
}
