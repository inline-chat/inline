/**
 * What a person does to a view in a test: find a control by the words on it,
 * press it, type in a field, and watch that Solid reported nothing. Used only
 * by `*.test.tsx`.
 */

import { update } from "@inline/reactive/solid/testing"
import { expect, vi } from "vitest"

const nameOf = (element: Element) => element.getAttribute("aria-label") ?? element.textContent?.trim()
/** A closed dialog's parts are in the document and not on the screen. */
const onScreen = (element: Element) => !element.closest("dialog:not([open])")

const buttons = (name: string, root: ParentNode) =>
  [...root.querySelectorAll<HTMLButtonElement>("button, [role^=menuitem]")].filter((item) => nameOf(item) === name && onScreen(item))

export const hasButton = (name: string, root: ParentNode = document) => buttons(name, root).length > 0

/** The one button of that name. */
export const button = (name: string, root: ParentNode = document) => {
  const found = buttons(name, root)
  if (found.length !== 1) throw new Error(`${found.length} buttons "${name}" on the screen`)
  return found[0]!
}

export const press = (name: string, root: ParentNode = document) => {
  const element = button(name, root)
  // A disabled button takes no click in a browser either; here it would pass for a press that did nothing.
  if (element.disabled) throw new Error(`"${name}" is disabled`)
  update(() => element.click())
}

export const field = (name: string) => {
  const found = document.querySelector<HTMLInputElement>(`input[name="${name}"]`)
  if (!found) throw new Error(`No field "${name}"`)
  return found
}

export const typeIn = (input: HTMLInputElement, text: string) =>
  update(() => {
    input.value = text
    input.dispatchEvent(new InputEvent("input", { bubbles: true }))
  })

export const alertDialog = () => document.querySelector<HTMLDialogElement>('dialog[role="alertdialog"][open]')

/** Collects what Solid and the app say on the console; `check()` in `afterEach` fails on anything. */
export const watchConsole = () => {
  const reports: string[] = []
  const record = (...args: unknown[]) => void reports.push(args.map(String).join(" "))
  vi.spyOn(console, "warn").mockImplementation(record)
  vi.spyOn(console, "error").mockImplementation(record)
  return {
    check: () => {
      vi.restoreAllMocks()
      expect(reports).toEqual([])
    },
  }
}
