/**
 * Message actions for a signed-in session: what only views can do for the
 * session's `SessionActions` (`@inline/view/features`, `session.actions`),
 * and the layers they open. The lists the menus show are
 * `messageRowActions`; their Delete asks through the hook below.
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
 *   picker) is `MessageLayers` (`message-layers.ts`). Nothing runs until the
 *   user answers.
 * - Two panes can show one chat: a message action acts in the pane it was
 *   used in, so composers, lists and selections are registered with theirs.
 *
 * Framework-free; the shell creates one per session with `createModel`.
 */

import type { ActionAnswer, MessageRow, MessageRowId } from "@inline/core-protocol"
import type { ChatID, MessageID } from "@inline/ids"
import type { Dispose } from "@inline/reactive"
import type { Rect, ToastTone } from "@inline/ui"
import { toAppUrl, type Destination } from "@inline/view"
import type { UserID } from "@inline/ids"
import type { ActionHooks, ActionNotice, MessageTarget, SessionActions } from "@inline/view/features"
import { replaceRange, type DocState } from "@inline/composer"
import { albumTargets } from "./albums"
import { answerToast } from "./bot-answer"
import { type Clip, rowContent, rowsContent, toClip } from "./clipboard"
import { MessageLayers } from "./message-layers"
import type { MessageSelection } from "./message-selection"

/** An edit of a message as it is now, for `startEdit`. */
export const editOf = ({ text, entities, media }: MessageRow, messageId: MessageID) =>
  [
    { messageId, ...(media ? { mayBeEmpty: true } : {}) },
    { text, ...(entities ? { entities } : {}) },
  ] as const

/** What reply and edit need from a chat's composer (`ComposerModel` fits). */
export type ActionComposer = {
  readonly composer: {
    setReply(target: { messageId: MessageID } | null): void
    startEdit(target: { messageId: MessageID; mayBeEmpty?: boolean }, content: { text: string; entities?: MessageRow["entities"] }): void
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
    readonly actions: Pick<SessionActions, "target" | "toggleReaction" | "toggleAck"> &
      Partial<Pick<SessionActions, "addReaction" | "forwardTo" | "deleteMany">>
    attachActions(hooks: ActionHooks): () => void
  }
  /** Write text to the clipboard, and `html` for apps that take formatting. */
  readonly copyText: (text: string, html?: string) => Promise<boolean> | void
  /** Open a web page outside the app (a bot's answer may be one). */
  readonly openExternal: (url: string) => void
  /** Show a toast. */
  readonly toast: (input: { id?: string; title: string; description?: string; tone?: ToastTone; duration?: number; action?: { label: string; onAction: () => void } }) => void
  /** The page's origin for message links. Default the app's. */
  readonly origin?: string
  /** True while the page has a non-empty text selection (Copy Text then leaves Cmd/Ctrl+C to the browser). */
  readonly isTextSelected?: () => boolean
  /** Save a message's media to the device (Save Image, Save Video, Save Audio, Save File). */
  readonly saveMedia?: (target: MessageTarget) => void
  /** Put a message's photo on the clipboard, from the click. */
  readonly copyImage?: (target: MessageTarget) => void
  /** The text selected inside a message row, or undefined (Quote and Copy Selected Text are offered only then). */
  readonly selectedTextIn?: (rowId: MessageRowId) => { readonly text: string; readonly clip: Clip } | undefined
  /** The rectangle of a message row on screen, to anchor the picker when the menu (not a button) opened it. */
  readonly rowRect?: (rowId: MessageRowId) => Rect | null
  /** Go somewhere (Reply in Thread, Open in New Tab). Without it the actions are left out. */
  readonly open?: ActionHooks["open"]
  /** Show where a thread's title is edited (Rename Thread). Without it the action is left out. */
  readonly renameThread?: ActionHooks["renameThread"]
  readonly editFolder?: ActionHooks["editFolder"]
}

/** What the layers need from the session and from the lists on screen. */
export type MessageLayersHost = {
  readonly actions: MessageActionsOptions["session"]["actions"]
  readonly toast: MessageActionsOptions["toast"]
  readonly rowRect?: MessageActionsOptions["rowRect"]
  /** The chat's list, in the pane used last. */
  anchorsFor(chatId: ChatID): PickerAnchors | undefined
}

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

export class MessageActions {
  /** What opens above the page. The shell renders it. */
  readonly layers: MessageLayers

  readonly #options: MessageActionsOptions
  readonly #composers = new Map<ChatID, ActionComposer[]>()
  readonly #anchors = new Map<ChatID, PickerAnchors[]>()
  #detach: Dispose | undefined

  constructor(options: MessageActionsOptions) {
    this.#options = options
    this.layers = new MessageLayers({
      actions: options.session.actions,
      toast: options.toast,
      rowRect: options.rowRect,
      anchorsFor: (chatId) => this.#inTouchedPane(chatId, this.#anchors.get(chatId)),
    })
  }

  /** Forward one message or several of one chat. `after` runs once they are sent on. */
  startForward(targets: readonly MessageTarget[], after?: () => void): void {
    if (targets.length > 0) this.layers.startForward(targets, after)
  }

  /** Delete several messages after one confirmation. `after` runs when confirmed. */
  deleteMany(targets: readonly MessageTarget[], after?: () => void): void {
    if (targets.length > 0) this.layers.deleteMany(targets, after)
  }

  /** Ask in the confirmation alert; `run` on confirm, `cancel` otherwise. */
  ask(request: ConfirmRequest): void {
    this.layers.ask(request)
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

  copy({ text, html }: Clip): Promise<boolean> | void {
    return this.#options.copyText(text, html)
  }

  /** Copy several messages, in the order given, and say so as the Mac does. */
  copyMany(rows: readonly MessageRow[], nameOf: (row: MessageRow) => string): void {
    const words = rows.filter((row) => rowContent(row).text.trim())
    if (words.length === 0) return
    void Promise.resolve(this.copy(toClip(rowsContent(words, nameOf)))).then((copied) =>
      this.#options.toast(
        copied === false
          ? { id: "copied-messages", title: "Couldn't copy the messages", tone: "error", duration: 3000 }
          : { id: "copied-messages", title: words.length === 1 ? "Copied message" : `Copied ${words.length} messages`, tone: "success", duration: 3000 },
      ),
    )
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
          composer.composer.startEdit(...editOf(target.row, messageId)),
        ),
      ...(options.selectedTextIn
        ? {
            selection: (target: MessageTarget) => {
              const selected = options.selectedTextIn?.(target.rowId)
              return selected && { text: selected.text, copy: () => this.copy(selected.clip) }
            },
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
      copyText: (_text, target) => this.copy(toClip(rowContent(target.row))),
      copyLink: (destination: Destination) =>
        void Promise.resolve(options.copyText(toAppUrl(destination, options.origin ?? "https://app.inline.chat"))).then((copied) =>
          options.toast(
            copied === false
              ? { id: "copied-link", title: "Failed to copy message link", tone: "error", duration: 3000 }
              : { id: "copied-link", title: "Copied message link", tone: "success", duration: 3000 },
          ),
        ),
      openReactionPicker: (target, anchor, button) =>
        this.layers.openPicker(target, isRect(anchor) ? anchor : undefined, isElement(button) ? button : undefined),
      notify: (notice: ActionNotice) =>
        options.toast({ id: `action:${notice.kind}`, title: notice.title, description: notice.text, tone: notice.tone }),
      archived: (undo) => options.toast({ id: "archived", title: "Chat archived", tone: "success", duration: 6000, action: { label: "Undo", onAction: undo } }),
      answer: (answer: ActionAnswer, pressedAt: number) => {
        const toast = answerToast(answer, options.openExternal, pressedAt)
        if (toast) options.toast(toast)
      },
      ...(options.session.actions.forwardTo ? { forward: (target: MessageTarget) => this.startForward(albumTargets(target, options.session.actions)) } : {}),
      select: (target: MessageTarget) => {
        const selection = this.#touchedSelection(target.chatId)
        for (const member of albumTargets(target, options.session.actions)) selection?.begin(member.rowId)
      },
      ...(options.open ? { open: options.open } : {}),
      ...(options.renameThread ? { renameThread: options.renameThread } : {}),
      ...(options.editFolder ? { editFolder: options.editFolder } : {}),
      // Every delete of a sent message asks first (`SessionActions.delete` calls this; a sending one is cancelled at once).
      confirmDelete: (target, proceed) => this.layers.confirmDelete(target, proceed),
      ...(options.isTextSelected ? { isTextSelected: options.isTextSelected } : {}),
    }
  }

  /** A chat's list, while a pane shows it: where its pickers point. */
  registerPickerAnchors(chatId: ChatID, anchors: PickerAnchors, paneId?: string): Dispose {
    const unregister = this.#register(this.#anchors, chatId, anchors, paneId)
    return () => {
      this.layers.leave(anchors)
      unregister()
    }
  }

  /** A reaction chip on a row: add or remove the viewer's reaction. */
  toggleReaction(rowId: MessageRowId, emoji: string): void {
    const target = this.#options.session.actions.target(rowId)
    if (target) this.#options.session.actions.toggleReaction(target, emoji)
  }

  /** The pill of those who acked a row: ack it, or take the viewer's Ack back. */
  toggleAck(rowId: MessageRowId): void {
    const target = this.#options.session.actions.target(rowId)
    if (target) this.#options.session.actions.toggleAck(target)
  }

  /** All emoji, for "+" beside the quick reactions in a message's menu. */
  openFullPicker(rowId: MessageRowId): void {
    const target = this.#options.session.actions.target(rowId)
    if (target) this.layers.openPicker(target, undefined, undefined, true)
  }

  /** An emoji clicked in a message's text: only ever adds it. False when it did not. */
  addReaction(rowId: MessageRowId, emoji: string): boolean {
    const target = this.#options.session.actions.target(rowId)
    return target !== undefined && this.#options.session.actions.addReaction?.(target, emoji) !== undefined
  }

  /** A chat's composer, while its pane shows it. */
  registerComposer(chatId: ChatID, composer: ActionComposer, paneId?: string): Dispose {
    return this.#register(this.#composers, chatId, composer, paneId)
  }

  dispose(): void {
    this.#detach?.()
    this.#detach = undefined
    this.layers.dispose()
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
