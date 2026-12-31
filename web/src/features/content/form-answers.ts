/**
 * What was typed and chosen in bot forms, for the session (the Mac's
 * `MessageFormDraftStore`): leaving the chat, scrolling the message away and
 * an update of it lose nothing. In memory only, since a form can ask for a
 * secret; `dispose()` on sign-out.
 *
 * A form that was sent keeps its state without its secrets, so it says "Sent"
 * and is not offered again. Its answers go when the bot closes it, and when
 * its message is gone.
 */

import type { FormBlock } from "@inline/chat-ui"
import type { MessageRowId } from "@inline/core-protocol"
import { FormController } from "./form-controller"

/** Whether a form can no longer be answered: its message was deleted, or no longer has it open. False when unknown. */
export type FormGone = (rowId: MessageRowId, formId: string) => boolean

type Entry = { readonly controller: FormController; readonly rowId: MessageRowId; readonly formId: string; views: number }

export class FormAnswers {
  readonly #entries = new Map<string, Entry>()
  readonly #gone: FormGone

  constructor(gone: FormGone = () => false) {
    this.#gone = gone
  }

  /** The form's answers for a view of it, which disposes the lease when it goes. */
  open(rowId: MessageRowId, form: FormBlock): { readonly controller: FormController; dispose(): void } {
    const key = `${rowId} ${form.formId}`
    let entry = this.#entries.get(key)
    if (!entry || form.closed) {
      entry = { controller: new FormController(form), rowId, formId: form.formId, views: 0 }
      if (form.closed) this.#entries.delete(key)
      else this.#entries.set(key, entry)
    }
    const opened = entry
    opened.views += 1
    return {
      controller: opened.controller,
      dispose: () => {
        opened.views -= 1
        if (opened.views > 0 || this.#entries.get(key) !== opened) return
        const untouched = !opened.controller.unsent && opened.controller.session.peek().phase === "editing"
        if (untouched || this.#gone(rowId, form.formId)) this.#entries.delete(key)
      },
    }
  }

  /** Whether some form holds answers a reload would lose. */
  get unsaved(): boolean {
    for (const [key, { controller, rowId, formId }] of this.#entries) {
      if (!controller.unsent) continue
      if (!this.#gone(rowId, formId)) return true
      this.#entries.delete(key)
    }
    return false
  }

  dispose(): void {
    this.#entries.clear()
  }
}
