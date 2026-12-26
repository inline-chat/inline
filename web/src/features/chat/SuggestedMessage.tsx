/**
 * A bot's suggested next message, where the empty composer's placeholder is
 * (Mac `ComposeSuggestionController`): Tab, or a tap on a touch screen, puts it
 * in the field to edit and send, Escape or typing drops it. Hidden while a sent message is edited. In
 * the content chunk: a suggestion comes from the server, after an agent's turn.
 */

import type { ComposeSuggestionResource } from "@inline/core-protocol"
import type { ChatID } from "@inline/ids"
import { computed, effect } from "@inline/reactive"
import { attach, createModel } from "@inline/reactive/solid"
import { color } from "@inline/ui/tokens/color.stylex"
import { font } from "@inline/ui/tokens/font.stylex"
import type { AccountSession } from "@inline/view/features"
import * as stylex from "@stylexjs/stylex"
import { Show } from "solid-js"
import { composerPlaceholder } from "../composer/ComposerView"
import type { ComposerModel } from "../composer/model"

export function SuggestedMessage(props: { session: AccountSession; chatId: ChatID; model: ComposerModel }) {
  // The chat's view is keyed by the chat: all of these are fixed for its life.
  const model = createModel(() => {
    const { chatId, model: view, session } = props
    const { composer, suggested } = view
    const subscription = session.client.subscribe({ kind: "composeSuggestion", chatId })
    const text = computed(() => {
      const resource = subscription.resource.get()
      return resource?.kind === "composeSuggestion" ? (resource as ComposeSuggestionResource).text : undefined
    })
    const dismiss = () => void session.client.intent({ kind: "dismissSuggestion", chatId })
    const accept = () => {
      const shown = suggested.peek()
      if (shown === undefined) return
      dismiss()
      composer.insertText(shown)
    }
    const stopShowing = effect(() => {
      suggested.set(view.empty.get() && composer.editing.get() === null ? text.get() : undefined)
    })
    // One that comes while something is being written waits for the next key.
    let first = true
    const stopTyping = effect(() => {
      const typed = composer.doc.get().text.length > 0
      if (!first && typed && composer.editing.peek() === null && text.peek() !== undefined) dismiss()
      first = false
    })
    /** While it shows. After the files' own Escape, before the editor's keys. */
    const keys = () => {
      const surface = view.surfaceElement()
      const onKeyDown = (event: KeyboardEvent) => {
        if (suggested.peek() === undefined || event.isComposing || event.shiftKey || event.metaKey || event.ctrlKey || event.altKey) return
        // A reply's Escape clears the reply first.
        if (event.key !== "Tab" && (event.key !== "Escape" || composer.reply.peek())) return
        event.preventDefault()
        event.stopImmediatePropagation()
        if (event.key === "Tab") accept()
        else dismiss()
      }
      surface?.addEventListener("keydown", onKeyDown, { capture: true })
      return () => surface?.removeEventListener("keydown", onKeyDown, { capture: true })
    }
    return {
      suggested,
      keys,
      tap: () => {
        accept()
        view.focus()
      },
      dispose: () => {
        stopShowing()
        stopTyping()
        suggested.set(undefined)
        subscription.unsubscribe()
      },
    }
  })
  return (
    <Show when={model.suggested.get()}>
      {(text) => (
        <div ref={attach(model.keys)} aria-hidden="true" {...stylex.attrs(composerPlaceholder, styles.place)}>
          <span dir="auto" onClick={model.tap} {...stylex.attrs(styles.text)}>
            {text()}
          </span>
          <span {...stylex.attrs(styles.key)}>Tab</span>
        </div>
      )}
    </Show>
  )
}

const styles = stylex.create({
  place: { alignItems: "center", gap: "6px" },
  // As on the Mac, a click only goes to the field; as on the iPhone, a tap takes it.
  text: { minInlineSize: 0, overflow: "hidden", textOverflow: "ellipsis", pointerEvents: { default: "none", "@media (pointer: coarse)": "auto" } },
  // The Mac's key hint. A phone has no Tab key.
  key: {
    display: { default: "block", "@media (pointer: coarse)": "none" },
    flexShrink: 0,
    paddingInline: "5px",
    paddingBlock: "1px",
    borderWidth: "1px",
    borderStyle: "solid",
    borderColor: `color-mix(in srgb, ${color.placeholderText} 50%, transparent)`,
    borderRadius: "4px",
    fontFamily: font.familySystem,
    fontSize: "10px",
    fontWeight: font.weightMedium,
    lineHeight: "12px",
  },
})
