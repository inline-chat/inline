/**
 * Type or paste anywhere to reach the composer. A capture-phase `keydown`
 * listener on the document moves focus to the active composer before the
 * browser handles a plain character key, so the character lands in the
 * editor (the rule is `shouldFocusForKey`, text.ts); a `paste` listener hands
 * a paste that no field would take to it (`ComposerModel.paste`). The app
 * shell installs it once and points it at whichever composer is active.
 */

import { isPastePlainKey } from "@inline/composer"
import type { Dispose } from "@inline/reactive"
import { isEditableTarget } from "./dom"
import type { ComposerModel } from "./model"
import { eventKey } from "@inline/view"
import { shouldFocusForKey } from "./text"

export const listenTypeAnywhere = (
  doc: Document,
  activeComposer: () => ComposerModel | null,
  onFocused?: (key: string) => void,
): Dispose => {
  /** The last key was "Paste and Match Style", so the paste it brings is plain text. */
  let plainPaste = false
  const onKeyDown = (event: KeyboardEvent) => {
    const model = activeComposer()
    plainPaste = !!model && isPastePlainKey(
      { key: eventKey(event) ?? event.key, shiftKey: event.shiftKey, altKey: event.altKey, ctrlKey: event.ctrlKey, metaKey: event.metaKey },
      model.platform,
    )
    if (!model) return
    const take = shouldFocusForKey(event, {
      targetIsEditable: isEditableTarget(event.target),
      composerFocused: model.focused.peek(),
    })
    if (take && model.focus()) onFocused?.(event.key)
  }
  const onPaste = (event: ClipboardEvent) => {
    const plain = plainPaste
    plainPaste = false
    const model = activeComposer()
    const data = event.clipboardData
    if (!model || !data || event.defaultPrevented || model.focused.peek()) return
    // The event goes to the page's selection, which may be outside the field or dialog that has focus.
    if (isEditableTarget(event.target) || isEditableTarget(doc.activeElement)) return
    if (model.paste(data, { plain })) event.preventDefault()
  }
  doc.addEventListener("keydown", onKeyDown, { capture: true })
  doc.addEventListener("paste", onPaste, { capture: true })
  return () => {
    doc.removeEventListener("keydown", onKeyDown, { capture: true })
    doc.removeEventListener("paste", onPaste, { capture: true })
  }
}
