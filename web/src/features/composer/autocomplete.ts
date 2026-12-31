/**
 * The autocomplete list for the composer's active trigger (`@`, `:`, `/`).
 *
 * Framework-free. The rows come from the caller's `suggest` function, and
 * the keyboard cursor is the UI kit's listbox in its passive form
 * (`autocomplete-cursor.ts`). Accepting goes back to the composer controller,
 * then to the row's own `onAccept` (the emoji source counts the pick there).
 * Focus never leaves the editor: the composer's binding routes arrows, Enter,
 * Tab and Escape here while a trigger is active, and never during a
 * composition.
 */

import type { AutocompleteItem, Trigger, TriggerKind } from "@inline/composer"
import { computed, type ReadSignal } from "@inline/reactive"
import { createAutocompleteCursor } from "./autocomplete-cursor"

export type ComposerSuggestion = {
  /** Unique within one list. */
  id: string
  /** The name shown, and what screen readers announce. */
  title: string
  /** A second line or trailing detail: a username, a command's description. */
  subtitle?: string
  /** A person or group: the kit's `Avatar` (a letter on the Mac palette, or `src`). */
  avatar?: { name: string; seed?: string; src?: string; transparent?: boolean }
  /** A leading character, for emoji. */
  glyph?: string
  /** What accepting the row inserts. */
  item: AutocompleteItem
  /** Choosing it with Enter or a click also sends the message (a command that takes nothing more). Tab only inserts. */
  sendsAtOnce?: boolean
  /**
   * Called once after the row was accepted and inserted (Enter, Tab or a
   * click); never for a list that was dismissed or a row that was not
   * inserted. The emoji source records the pick for recents here.
   */
  onAccept?: () => void
}

/**
 * Suggestions for a trigger. Called inside a computed: it may read signals
 * (a member list, search results that arrive later) and the list updates
 * when they change. Return the rows in order; an empty list hides the popup.
 */
export type SuggestFn = (trigger: Trigger) => readonly ComposerSuggestion[]

export type ComposerAutocompleteOptions = {
  /** The composer controller's active trigger. */
  trigger: ReadSignal<Trigger | null>
  /** Whether the editor has focus. The popup hides while it does not. */
  focused: ReadSignal<boolean>
  suggest?: SuggestFn
  /** The composer controller's `acceptAutocomplete`. */
  accept: (item: AutocompleteItem) => boolean
  /** Send the message a `sendsAtOnce` row was put in. */
  send?: () => void
  label?: string
}

export type ComposerAutocomplete = ReturnType<typeof createComposerAutocomplete>

const none: readonly ComposerSuggestion[] = Object.freeze([])

const sameSuggestions = (a: readonly ComposerSuggestion[], b: readonly ComposerSuggestion[]) =>
  a === b || (a.length === b.length && a.every((s, i) => s === b[i]))

export const createComposerAutocomplete = (options: ComposerAutocompleteOptions) => {
  const suggestions = computed<readonly ComposerSuggestion[]>(
    () => {
      const trigger = options.trigger.get()
      if (!trigger || !options.suggest) return none
      try {
        return options.suggest(trigger)
      } catch {
        // A failing source shows no list rather than breaking the composer.
        return none
      }
    },
    { equals: sameSuggestions },
  )

  const kind = computed<TriggerKind | null>(() => options.trigger.get()?.kind ?? null)

  const isOpen = computed(() => options.focused.get() && options.trigger.get() !== null && suggestions.get().length > 0)

  const accept = (id: string, how?: "insert"): boolean => {
    const suggestion = suggestions.peek().find((s) => s.id === id)
    if (!suggestion) return false
    if (!options.accept(suggestion.item)) return false
    try {
      suggestion.onAccept?.()
    } catch {
      // A failing hook never undoes the insertion.
    }
    if (suggestion.sendsAtOnce && how !== "insert") options.send?.()
    return true
  }

  const cursor = createAutocompleteCursor({
    suggestions,
    trigger: options.trigger,
    isOpen,
    accept,
    ...(options.label ? { label: options.label } : {}),
  })

  return {
    suggestions: suggestions as ReadSignal<readonly ComposerSuggestion[]>,
    kind: kind as ReadSignal<TriggerKind | null>,
    isOpen: isOpen as ReadSignal<boolean>,
    /** The keyboard cursor's listbox: the popup's rows. */
    listbox: cursor.listbox,
    /** The active option's DOM id while the list is open, for the editor's `aria-activedescendant`. */
    activeDescendant: cursor.activeDescendant,
    /**
     * A key routed from the composer while a trigger is active. Returns true when
     * the list used it. Escape is left to the controller, which dismisses the
     * trigger; with no rows on screen every key keeps its plain meaning.
     */
    handleKey: cursor.handleKey,
    accept,
    dispose: cursor.dispose,
  }
}
