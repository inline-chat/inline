/**
 * What message actions open above the page: the reaction picker, the
 * Forward picker and the confirmation alert (a delete, a bot button with a
 * confirm step), rendered once by `MessageActionLayers.tsx`. In the layers
 * chunk (`src/app/layers-chunk.ts`), with the kit's popover and dialog, warmed
 * right after the first paint; `MessageActions` holds what is asked before it
 * is here.
 *
 * - Nothing runs until the user answers. Closing without an answer (Cancel,
 *   Escape, the session ending) declines.
 * - The picker points at the row's Add Reaction button in the list of the
 *   pane used last (`PickerAnchors`), and the row stays active while it is open.
 *
 * Framework-free; one per session.
 */

import type { ChatID } from "@inline/ids"
import { signal, type ReadSignal } from "@inline/reactive"
import { DialogController, PopoverController, type Rect } from "@inline/ui"
import type { MessageTarget } from "@inline/view/features"
import { albumTargets } from "./albums"
import type { ConfirmRequest, MessageLayersHost, PickerAnchors } from "./message-actions"

/** The few reactions the picker offers until the emoji picker's code is there (first use right after load). */
export const QUICK_REACTIONS: readonly string[] = ["👍", "❤️", "😂", "😮", "😢", "🙏", "🔥", "✅"]

export const deleteConfirmText = {
  title: "Delete message?",
  description: "It will be deleted for everyone in this chat. This can't be undone.",
  confirmLabel: "Delete",
} as const

type LayerCallbacks = { pickerClosed(): void; confirmClosed(): void; forwardClosed(): void; anchor(): Rect | null }

/** The kit's controllers for the layers. */
export type LayerControllers = {
  readonly picker: PopoverController
  readonly confirm: DialogController
  readonly forward: DialogController
}

const kitControllers = (callbacks: LayerCallbacks): LayerControllers => ({
  picker: new PopoverController({
    placement: "top-start",
    offset: 6,
    role: "dialog",
    label: "Add reaction",
    anchor: callbacks.anchor,
    onOpenChange: (open) => {
      if (!open) callbacks.pickerClosed()
    },
  }),
  confirm: new DialogController({
    role: "alertdialog",
    label: "Confirm",
    onOpenChange: (open) => {
      if (!open) callbacks.confirmClosed()
    },
  }),
  forward: new DialogController({
    role: "dialog",
    label: "Forward",
    // The chat filter first, as on the Mac and in Telegram: type a name and press Return.
    initialFocus: () => forwardSearchField(),
    onOpenChange: (open) => {
      if (!open) callbacks.forwardClosed()
    },
  }),
})

/** The Forward dialog's search field, once it is in the page. */
const forwardSearchField = (): HTMLElement | null =>
  typeof document === "undefined" ? null : document.querySelector<HTMLElement>("input[data-forward-search]")

export class MessageLayers implements LayerControllers {
  readonly picker: PopoverController
  readonly confirm: DialogController
  readonly forward: DialogController

  readonly #host: MessageLayersHost
  readonly #pickerTarget = signal<MessageTarget | undefined>(undefined)
  /** The message the picker reacts to, while it is open. */
  readonly pickerTarget: ReadSignal<MessageTarget | undefined> = this.#pickerTarget
  readonly #pending = signal<ConfirmRequest | undefined>(undefined)
  /** What the alert asks, while it is open. */
  readonly pendingConfirm: ReadSignal<ConfirmRequest | undefined> = this.#pending
  readonly #forwardTargets = signal<readonly MessageTarget[] | undefined>(undefined)
  /** The messages the Forward picker is open for (one from a menu, several from a selection). */
  readonly forwardTargets: ReadSignal<readonly MessageTarget[] | undefined> = this.#forwardTargets
  #afterForward: (() => void) | undefined
  #pickerAnchor: Rect | null = null
  /** The list holding the open picker's anchor. */
  #anchored: PickerAnchors | undefined

  constructor(host: MessageLayersHost, controllers: (callbacks: LayerCallbacks) => LayerControllers = kitControllers) {
    this.#host = host
    const { picker, confirm, forward } = controllers({
      pickerClosed: () => {
        this.#pickerTarget.set(undefined)
        this.#releaseAnchor()
      },
      forwardClosed: () => this.#forwardTargets.set(undefined),
      confirmClosed: () => {
        // Closed without the confirm button (Cancel, Escape, the session ending): declined.
        const pending = this.#pending.peek()
        this.#pending.set(undefined)
        pending?.cancel?.()
      },
      anchor: () => this.#pickerAnchor,
    })
    this.picker = picker
    this.confirm = confirm
    this.forward = forward
  }

  /** Ask in the confirmation alert; `run` on confirm, `cancel` otherwise. A new question replaces an open one (declining it). */
  ask(request: ConfirmRequest): void {
    const previous = this.#pending.peek()
    this.#pending.set(undefined)
    previous?.cancel?.()
    this.#pending.set(request)
    this.confirm.open()
  }

  /** The user confirmed what the alert asks. */
  confirmPending(): void {
    const pending = this.#pending.peek()
    this.#pending.set(undefined)
    this.confirm.close("action")
    pending?.run()
  }

  /** The user declined. */
  cancelPending(): void {
    this.confirm.close("button")
  }

  /** Delete a sent message after asking. An album's bubble deletes the whole album, after one question. */
  confirmDelete(target: MessageTarget, proceed: () => void): void {
    const album = albumTargets(target, this.#host.actions)
    if (album.length > 1) this.deleteMany(album)
    else this.ask({ ...deleteConfirmText, destructive: true, target, run: proceed })
  }

  /** Delete several messages after one confirmation ("Delete 3 messages?"). `after` runs when confirmed. */
  deleteMany(targets: readonly MessageTarget[], after?: () => void): void {
    const count = targets.length
    this.ask({
      ...deleteConfirmText,
      ...(count > 1 ? { title: `Delete ${count} messages?`, description: "They will be deleted for everyone in this chat. This can't be undone." } : {}),
      destructive: true,
      run: () => {
        this.#host.actions.deleteMany?.(targets)
        after?.()
      },
    })
  }

  /** Open the Forward picker for messages of one chat. `after` runs once they are sent on. */
  startForward(targets: readonly MessageTarget[], after?: () => void): void {
    this.#forwardTargets.set(targets.flatMap((target) => albumTargets(target, this.#host.actions)))
    this.#afterForward = after
    this.forward.open()
  }

  /** Forward the picker's messages to `chatId`, then close the picker. */
  forwardTo(chatId: ChatID, title: string): void {
    const targets = this.#forwardTargets.peek()
    const after = this.#afterForward
    this.#afterForward = undefined
    this.forward.close("action")
    this.#forwardTargets.set(undefined)
    if (!targets) return
    const handle = this.#host.actions.forwardTo?.(targets, chatId)
    if (handle) after?.()
    void handle?.outcome.then((outcome) => {
      if (outcome.status !== "confirmed") return
      this.#host.toast({ id: "forwarded", title: `Forwarded to ${title}`, tone: "success" })
    })
  }

  /**
   * Open the picker for a message: at a quick action's rectangle, else at
   * the row's Add Reaction button or bubble (the chat's list, when one shows
   * it), else at the row. The list keeps the row active while it is open.
   * A click on the `button` it already stands at closes it.
   */
  openPicker(target: MessageTarget, anchor?: Rect, button?: Element): void {
    if (button && this.picker.isOpenFrom(button)) return this.picker.close()
    this.#releaseAnchor()
    const anchors = this.#host.anchorsFor(target.chatId)
    const rect = anchor ?? anchors?.reactionAnchor(target.rowId) ?? this.#host.rowRect?.(target.rowId) ?? null
    this.#pickerAnchor = rect
    anchors?.setPickerAnchor(target.rowId, rect ?? undefined)
    this.#anchored = anchors
    // From the menu or a command it stands at the row's Add Reaction button too.
    const at = button ?? (anchor ? null : (anchors?.reactionButton?.(target.rowId) ?? null))
    this.#pickerTarget.set(target)
    this.picker.open({ button: at })
  }

  /** A reaction was chosen in the picker. */
  choose(emoji: string): void {
    const target = this.#pickerTarget.peek()
    this.picker.close()
    this.#pickerTarget.set(undefined)
    this.#releaseAnchor()
    if (target) this.#host.actions.toggleReaction(target, emoji)
  }

  /** This list is going away: an open picker lets go of it. */
  leave(anchors: PickerAnchors): void {
    if (this.#anchored === anchors) this.#releaseAnchor()
  }

  #releaseAnchor(): void {
    const anchored = this.#anchored
    this.#anchored = undefined
    anchored?.setPickerAnchor(null)
  }

  dispose(): void {
    this.picker.close()
    this.confirm.close("action")
    this.#pending.set(undefined)
    this.#pickerTarget.set(undefined)
    this.#releaseAnchor()
  }
}

/** What the emoji reaction picker needs from the message it opened for: its text (its own emoji first) and the viewer's reactions. */
export const reactionTarget = (target: MessageTarget | undefined): { messageText: string | null; mine: string[] } => ({
  messageText: target?.row.text ?? null,
  mine: target?.row.reactions?.filter((reaction) => reaction.mine).map((reaction) => reaction.emoji) ?? [],
})
