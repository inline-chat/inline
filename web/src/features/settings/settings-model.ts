/**
 * Settings' model: which page shows, the search field and its results, and
 * revealing a searched row. Framework-free; the view renders it and hands it
 * elements through parts.
 *
 * The page is not owned here: it is the `settings` destination's, and choosing
 * one calls `onNavigate`, so the address and Back go through the workspace.
 */

import { computed, effect, signal, type ReadSignal } from "@inline/reactive"
import { ListboxController, systemClock, type Clock, type Part, type PlatformKind, type TimerHandle } from "@inline/ui"
import { isComposingEvent, type SettingsPage } from "@inline/view"
import { DEFAULT_SETTINGS_PAGE, findItem, isSettingsPageId, SETTINGS_ITEMS, SETTINGS_PAGES, type SettingsPageId } from "./catalog"
import { buildSearchIndex, searchSettings, type SettingsSearchEntry } from "./search"

/** How long a revealed row stays highlighted (the Mac app's 1.2 s). */
export const REVEAL_HIGHLIGHT_MS = 1200

export type SettingsModelOptions = {
  /** The destination's page: undefined for `/settings`. */
  readonly page: ReadSignal<SettingsPage | undefined>
  /** One column (a phone): the list of pages, or one of them. */
  readonly narrow: ReadSignal<boolean>
  /** Go to this page's address. */
  readonly onNavigate: (page: SettingsPageId) => void
  /** From a page back to the list, in one column. */
  readonly onShowList: () => void
  readonly clock?: Clock
  /** For the results' Cmd or Ctrl handling. */
  readonly platform?: PlatformKind
}

/** The minimal element surface the model touches, so tests can pass plain objects. */
type RevealTarget = Pick<HTMLElement, "querySelector"> & {
  scrollIntoView?: (options?: ScrollIntoViewOptions) => void
}

const FOCUSABLE =
  'input:not([disabled]), button:not([disabled]), select:not([disabled]), textarea:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])'

/** On each link of the page list, with its page's ID. */
export const PAGE_LINK_ATTRIBUTE = "data-settings-page"

export class SettingsModel {
  readonly index: readonly SettingsSearchEntry[] = buildSearchIndex(SETTINGS_PAGES, SETTINGS_ITEMS)
  /** The page on screen; undefined while a phone shows the list. An address the web has no page for opens the default one. */
  readonly current: ReadSignal<SettingsPageId | undefined>
  readonly narrow: ReadSignal<boolean>
  readonly query: ReadSignal<string>
  readonly searching: ReadSignal<boolean>
  readonly results: ReadSignal<readonly SettingsSearchEntry[]>
  /** Search results, driven from the search field (APG combobox with an always-visible listbox). */
  readonly resultList: ListboxController
  /** Around the page links: arrows, Home and End move through them, and the page with them beside it, as in the Mac sidebar. */
  readonly pageList: Part
  /** The search `<input>`. */
  readonly searchField: Part

  readonly #options: SettingsModelOptions
  readonly #clock: Clock
  readonly #query = signal("")
  readonly #highlighted = signal<string | null>(null)
  readonly #highlightSignals = new Map<string, ReadSignal<boolean>>()
  readonly #rows = new Map<string, RevealTarget>()
  readonly #rowParts = new Map<string, Part>()
  readonly #timers = new Set<TimerHandle>()
  #highlightTimer: TimerHandle | null = null
  #pending: { readonly id: string; readonly focus: boolean } | null = null
  #list: HTMLElement | null = null
  /** The page a phone came back to the list from. */
  #last: SettingsPageId = DEFAULT_SETTINGS_PAGE
  #disposed = false

  constructor(options: SettingsModelOptions) {
    this.#options = options
    this.#clock = options.clock ?? systemClock
    this.narrow = options.narrow
    this.current = computed(() => {
      const page = options.page.get()
      return isSettingsPageId(page) ? page : options.narrow.get() ? undefined : DEFAULT_SETTINGS_PAGE
    })
    this.query = this.#query
    this.searching = computed(() => this.#query.get().trim() !== "")
    this.results = computed(() => searchSettings(this.#query.get(), this.index))

    this.resultList = new ListboxController({
      items: () => this.results.get().map((result) => ({ id: result.id, label: result.title })),
      selectionMode: "none",
      clickRunsAction: true,
      activateOnHover: true,
      onAction: (id) => this.reveal(id, { focus: true }),
      label: "Search results",
      ...(options.platform ? { platform: options.platform } : {}),
      clock: this.#clock,
    })

    this.pageList = {
      attach: (element) => {
        this.#list = element
        const onKeyDown = (event: KeyboardEvent) => {
          if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
          if (this.#step(event)) event.preventDefault()
        }
        element.addEventListener("keydown", onKeyDown)
        return () => {
          element.removeEventListener("keydown", onKeyDown)
          if (this.#list === element) this.#list = null
        }
      },
    }

    this.searchField = {
      attach: (element) => {
        const input = element as HTMLInputElement
        input.setAttribute("role", "combobox")
        input.setAttribute("aria-autocomplete", "list")
        input.setAttribute("aria-controls", this.resultList.id)
        const stop = effect(() => {
          const searching = this.searching.get()
          const active = this.resultList.activeId.get()
          input.setAttribute("aria-expanded", String(searching))
          if (searching && active !== null) input.setAttribute("aria-activedescendant", this.resultList.optionDomId(active))
          else input.removeAttribute("aria-activedescendant")
        })
        const onKeyDown = (event: KeyboardEvent) => {
          if (event.defaultPrevented || isComposingEvent(event)) return
          if (this.handleSearchKey(event)) {
            event.preventDefault()
            if (event.key === "Escape") {
              input.value = ""
              event.stopPropagation()
            }
          }
        }
        input.addEventListener("keydown", onKeyDown)
        return () => {
          stop()
          input.removeEventListener("keydown", onKeyDown)
        }
      },
    }
  }

  /** From a page back to the list, in one column. */
  showList(): void {
    this.#last = this.current.peek() ?? this.#last
    this.#options.onShowList()
    // Once the list shows again.
    this.#later(() => this.focusList())
  }

  /** The user chose a page. */
  openPage(page: SettingsPageId): void {
    if (page !== this.current.peek()) this.#options.onNavigate(page)
  }

  /** Focus the page list at the page on screen, or the one a phone came back from. False while the list is not there. */
  focusList(): boolean {
    const page = this.current.peek() ?? this.#last
    const link = this.#links().find((link) => link.getAttribute(PAGE_LINK_ATTRIBUTE) === page)
    link?.focus({ preventScroll: true })
    return !!link && link.ownerDocument.activeElement === link
  }

  setQuery(text: string): void {
    this.#query.set(text)
    this.resultList.syncActive("first")
  }

  /**
   * Keys in the search field. Returns true when handled. While searching:
   * arrows move through the results, Enter reveals the active one (or the
   * first), Escape clears. With no query, Down moves focus to the page list.
   */
  handleSearchKey(event: Pick<KeyboardEvent, "key" | "shiftKey" | "altKey" | "ctrlKey" | "metaKey">): boolean {
    if (!this.searching.peek()) return event.key === "ArrowDown" && this.focusList()
    if (event.key === "Escape") {
      this.setQuery("")
      return true
    }
    if (event.key === "Enter") {
      const id = this.resultList.activeId.peek() ?? this.results.peek()[0]?.id
      if (id !== undefined) this.reveal(id, { focus: true })
      return true
    }
    if (event.key === "ArrowDown" || event.key === "ArrowUp" || event.key === "PageDown" || event.key === "PageUp") {
      return this.resultList.handleKeyDown(event, { typeahead: false, homeEnd: false })
    }
    return false
  }

  /**
   * Go to a row: open its page, scroll the row into view, highlight it for
   * a moment, and with `focus` move focus to its first control.
   */
  reveal(id: string, options: { readonly focus?: boolean } = {}): void {
    const spec = findItem(id)
    if (!spec) return
    const focus = options.focus ?? false
    const row = this.#rows.get(id)
    if (row && this.current.peek() === spec.page) {
      this.#later(() => this.#revealRow(id, row, focus))
      return
    }
    this.#pending = { id, focus }
    this.openPage(spec.page)
  }

  /** The element of a row, for `reveal`. Cached per row. */
  row(id: string): Part {
    let part = this.#rowParts.get(id)
    if (!part) {
      part = {
        attach: (element) => {
          this.#rows.set(id, element)
          const pending = this.#pending
          if (pending?.id === id) {
            this.#pending = null
            this.#later(() => this.#revealRow(id, element, pending.focus))
          }
          return () => {
            if (this.#rows.get(id) === element) this.#rows.delete(id)
          }
        },
      }
      this.#rowParts.set(id, part)
    }
    return part
  }

  /** True while a revealed row is highlighted. One signal per row. */
  isHighlighted(id: string): ReadSignal<boolean> {
    let cached = this.#highlightSignals.get(id)
    if (!cached) {
      cached = computed(() => this.#highlighted.get() === id)
      this.#highlightSignals.set(id, cached)
    }
    return cached
  }

  dispose(): void {
    this.#disposed = true
    for (const timer of this.#timers) this.#clock.clearTimeout(timer)
    this.#timers.clear()
    this.#clock.clearTimeout(this.#highlightTimer)
    this.#highlightTimer = null
    this.#rows.clear()
    this.#pending = null
  }

  #links(): HTMLElement[] {
    return [...(this.#list?.querySelectorAll<HTMLElement>(`[${PAGE_LINK_ATTRIBUTE}]`) ?? [])]
  }

  #step({ key, target }: Pick<KeyboardEvent, "key" | "target">): boolean {
    const links = this.#links()
    const from = links.indexOf(target as HTMLElement)
    if (from < 0) return false
    const to = key === "ArrowDown" ? from + 1 : key === "ArrowUp" ? from - 1 : key === "Home" ? 0 : key === "End" ? links.length - 1 : undefined
    if (to === undefined) return false
    const link = links[to]
    link?.focus()
    // On a phone the page would take the list's place.
    if (link && !this.narrow.peek()) this.openPage(link.getAttribute(PAGE_LINK_ATTRIBUTE) as SettingsPageId)
    return true
  }

  /** After the view has rendered what a signal change asked for (a hidden column is not focusable). */
  #later(fn: () => void): void {
    if (this.#disposed) return
    const timer = this.#clock.setTimeout(() => {
      this.#timers.delete(timer)
      if (!this.#disposed) fn()
    }, 0)
    this.#timers.add(timer)
  }

  #revealRow(id: string, row: RevealTarget, focus: boolean): void {
    row.scrollIntoView?.({ block: "center" })
    // In a row of several fields, the one with the item's name.
    if (focus) (row.querySelector<HTMLElement>(`[name="${id}"]`) ?? row.querySelector<HTMLElement>(FOCUSABLE))?.focus({ preventScroll: true })
    this.#clock.clearTimeout(this.#highlightTimer)
    this.#highlighted.set(id)
    this.#highlightTimer = this.#clock.setTimeout(() => {
      this.#highlightTimer = null
      if (this.#highlighted.peek() === id) this.#highlighted.set(null)
    }, REVEAL_HIGHLIGHT_MS)
  }
}
