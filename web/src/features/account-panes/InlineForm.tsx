/**
 * Forms inside a page, and what happens to the focus around them.
 *
 * `submitKeepingFocus` runs any form's action and sees to the focus after it:
 * while it runs, the kit's `busy` fields and buttons keep it. `InlineForm` is a form that takes
 * the place of the button that opened it (New Bot…, New Group…, Make
 * Private…): it starts in its first field, and its button has the focus back
 * when it closes. `InlineForms` knows which of a page part's forms is open.
 */

import { signal, type ReadSignal } from "@inline/reactive"
import { attach } from "@inline/reactive/solid"
import { color } from "@inline/ui/tokens/color.stylex"
import { space } from "@inline/ui/tokens/space.stylex"
import type { JSX } from "@solidjs/web"
import * as stylex from "@stylexjs/stylex"
import type { ActionForm } from "./form-model"

export type FormSubmitEvent = SubmitEvent & { currentTarget: HTMLFormElement }

const firstField = (form: HTMLFormElement): HTMLInputElement | undefined =>
  [...form.elements].find((field): field is HTMLInputElement => field instanceof HTMLInputElement && !field.disabled)

/** Whether the focus is nowhere, or still inside `form`: elsewhere it is the user's. */
const focusIsLoose = (form: HTMLFormElement): boolean => {
  const active = document.activeElement
  return !active || active === document.body || form.contains(active)
}

/**
 * Run a form's action; the focus is then back where it was, or after a
 * refusal in a field: the one in use, else the first. `run` resolves to
 * something false when it was refused.
 */
export const submitKeepingFocus = async <T,>(form: HTMLFormElement, run: () => Promise<T>): Promise<T> => {
  const held = document.activeElement
  const result = await run()
  // Once the page shows the result: a button may have nothing left to do then (Save), and is disabled.
  setTimeout(() => {
    if (!form.isConnected || !focusIsLoose(form)) return
    const own = held instanceof HTMLElement && form.contains(held) ? held : undefined
    // A press that focused nothing (a button in Safari) has nothing to go back to.
    if (result && !own) return
    const back = own && !own.matches(":disabled") && (result || own instanceof HTMLInputElement) ? own : (firstField(form) ?? own)
    back?.focus()
  })
  return result
}

/** Which form is open, by a name its opener gives it. One at a time: they share one `ActionForm`. */
export class InlineForms {
  readonly #open = signal<string | undefined>(undefined)
  #returning: string | undefined

  constructor(readonly form: ActionForm) {}

  get current(): ReadSignal<string | undefined> {
    return this.#open
  }

  open(id: string): void {
    // What an earlier form was refused for says nothing about this one.
    this.form.clearError()
    this.#returning = undefined
    this.#open.set(id)
  }

  close(): void {
    const element = document.activeElement
    const loose = !element || element === document.body || element.closest("[data-inline-form]") !== null
    const returning = loose ? this.#open.peek() : undefined
    this.#returning = returning
    // For the button drawn as the form goes. One drawn later (a private thread made public again) is not asked for.
    setTimeout(() => {
      if (this.#returning === returning) this.#returning = undefined
    })
    this.form.clearError()
    this.#open.set(undefined)
  }

  /** The button that opens `id`: drawn again when the form closes, with the focus. */
  opener(id: string): (element: HTMLElement) => void {
    return (element) => {
      if (this.#returning !== id) return
      this.#returning = undefined
      queueMicrotask(() => element.focus())
    }
  }

  dispose(): void {}
}

/** `onSubmit` resolves true when the action was taken: the form then closes. */
export function InlineForm(props: {
  forms: InlineForms
  onSubmit: (form: HTMLFormElement) => Promise<boolean>
  /** A line above it, as between a page's sections. */
  separated?: boolean
  children: JSX.Element
}) {
  const start = (form: HTMLFormElement) => queueMicrotask(() => firstField(form)?.focus())
  const submit = async (event: FormSubmitEvent) => {
    event.preventDefault()
    const form = event.currentTarget
    if (await submitKeepingFocus(form, () => props.onSubmit(form))) props.forms.close()
  }
  return (
    <form
      ref={attach(start)}
      data-inline-form=""
      onSubmit={(event) => void submit(event)}
      onInput={() => props.forms.form.clearError()}
      {...stylex.attrs(styles.form, !!props.separated && styles.separated)}
    >
      {props.children}
    </form>
  )
}

const styles = stylex.create({
  form: { display: "flex", flexDirection: "column", gap: space.md },
  separated: {
    paddingBlockStart: space.lg,
    borderBlockStartWidth: 1,
    borderBlockStartStyle: "solid",
    borderBlockStartColor: color.separator,
  },
})
