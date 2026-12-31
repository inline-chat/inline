/**
 * A click on an emoji in a message's text adds it as a reaction (Mac
 * `MessageEmojiClick`, iPhone `handleEmojiTap`). It is only a shortcut, so a
 * press that could mean something else does nothing: a hold, a drag, a
 * modifier, one that ends a text selection, one on a link, a mention or code,
 * one that only closes a menu or the keyboard, and a double click, which it waits out.
 */

import type { MessageRowId } from "@inline/core-protocol"
import { type Clock, hasOpenLayer, type Part, systemClock, Timer } from "@inline/ui"
import { messageEmojiAt } from "../emoji/quick"

/** A longer press is on its way to being a hold. */
const MAX_PRESS_MS = 400
/** From the press: the systems' double click interval. */
const DOUBLE_CLICK_MS = 500

const TEXT_SELECTOR = '[data-kind="messageText"]'
/** What has a click of its own, and code. */
const TAKEN_SELECTOR =
  'a, button, summary, label, code, pre, [role="link"], [role="button"], [data-kind="mention"], [data-kind="threadRef"], [data-kind="botCommand"]'

/** The place in the text nearest to a point, also for a point beside the text. */
const caretAt = (doc: Document, x: number, y: number): { node: Node; offset: number } | undefined => {
  if (typeof doc.caretPositionFromPoint === "function") {
    const place = doc.caretPositionFromPoint(x, y)
    return place ? { node: place.offsetNode, offset: place.offset } : undefined
  }
  // Safari had only this one for long.
  const range = doc.caretRangeFromPoint?.(x, y)
  return range ? { node: range.startContainer, offset: range.startOffset } : undefined
}

/** The emoji drawn at a point of a message's text. */
export const emojiAtPoint = (doc: Document, x: number, y: number): { readonly emoji: string; readonly node: Node; readonly start: number } | undefined => {
  const caret = caretAt(doc, x, y)
  const element = caret?.node.parentElement
  if (!caret || caret.node.nodeType !== 3 || !element?.closest(TEXT_SELECTOR) || element.closest(TAKEN_SELECTOR)) return undefined
  const text = caret.node.nodeValue ?? ""
  // The caret goes to the nearer side: the emoji under the point is after it, or before it.
  for (const index of [caret.offset, caret.offset - 1]) {
    const found = messageEmojiAt(text, index)
    if (!found) continue
    const range = doc.createRange()
    range.setStart(caret.node, found.start)
    range.setEnd(caret.node, found.start + found.emoji.length)
    const drawn = Array.from(range.getClientRects()).some((box) => x >= box.left && x <= box.right && y >= box.top && y <= box.bottom)
    if (drawn) return { ...found, node: caret.node }
  }
  return undefined
}

const isEditable = (element: Element | null): boolean =>
  element?.closest?.('input, textarea, [contenteditable=""], [contenteditable="true"]') != null

/** For the element around the rows: `react` gets the row and the emoji clicked in its text. */
export const emojiClicks = (
  rowIdOf: (target: EventTarget | null) => MessageRowId | null,
  react: (rowId: MessageRowId, emoji: string) => void,
  clock: Clock = systemClock,
): Part => ({
  attach: (element) => {
    const doc = element.ownerDocument
    const waiting = new Timer(clock)
    /** The last press, unless it already does something else. */
    let press: { readonly at: number; readonly x: number; readonly y: number } | undefined

    const onPress = (event: PointerEvent) => {
      waiting.stop()
      press = undefined
      if (event.button !== 0 || !event.isPrimary || !(event.target instanceof Node) || !element.contains(event.target)) return
      // It only closes what is open.
      if (hasOpenLayer(doc)) return
      // Its click only ends the selection.
      const selection = doc.getSelection()
      if (selection && !selection.isCollapsed && element.contains(selection.anchorNode)) return
      // A tap beside the field closes the keyboard.
      if (event.pointerType === "touch" && isEditable(doc.activeElement)) return
      press = { at: event.timeStamp, x: event.clientX, y: event.clientY }
    }
    const onClick = (event: MouseEvent) => {
      const from = press
      press = undefined
      if (!from || event.defaultPrevented || event.detail > 1 || event.shiftKey || event.ctrlKey || event.altKey || event.metaKey) return
      const elapsed = event.timeStamp - from.at
      const rowId = rowIdOf(event.target)
      if (elapsed >= MAX_PRESS_MS || rowId === null || doc.getSelection()?.isCollapsed === false) return
      const pressed = emojiAtPoint(doc, from.x, from.y)
      const released = emojiAtPoint(doc, event.clientX, event.clientY)
      if (!pressed || !released || pressed.node !== released.node || pressed.start !== released.start) return
      waiting.start(DOUBLE_CLICK_MS - elapsed, () => react(rowId, released.emoji))
    }
    const onWheel = (event: WheelEvent) => {
      // Fingers resting on the trackpad send wheel events that don't move.
      if (event.deltaX !== 0 || event.deltaY !== 0) waiting.stop()
    }
    // Ahead of the document's own listeners: one of them closes an open menu.
    const first = doc.defaultView ?? doc
    first.addEventListener("pointerdown", onPress as EventListener, true)
    doc.addEventListener("wheel", onWheel, { capture: true, passive: true })
    element.addEventListener("click", onClick)
    return () => {
      waiting.stop()
      first.removeEventListener("pointerdown", onPress as EventListener, true)
      doc.removeEventListener("wheel", onWheel, true)
      element.removeEventListener("click", onClick)
    }
  },
})
