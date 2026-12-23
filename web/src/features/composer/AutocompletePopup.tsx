/**
 * Part of the autocomplete chunk (`autocomplete-chunk.ts`), loaded on the
 * first trigger; `ComposerView` renders it once the chunk and the cursor
 * are here.
 *
 * The autocomplete popup: a `popover="manual"` layer placed at the trigger
 * character (`popup.ts`), holding the UI kit listbox in its
 * passive form (focus stays in the editor, which points at the active row
 * with `aria-activedescendant`). Rows read their own active state, so moving
 * the cursor updates two rows.
 */

import { attach, createModel } from "@inline/reactive/solid"
import { Avatar, sx } from "@inline/ui/solid"
import { color } from "@inline/ui/tokens/color.stylex"
import { font } from "@inline/ui/tokens/font.stylex"
import { radius } from "@inline/ui/tokens/radius.stylex"
import { shadow } from "@inline/ui/tokens/shadow.stylex"
import { space } from "@inline/ui/tokens/space.stylex"
import * as stylex from "@stylexjs/stylex"
import { For, Show } from "solid-js"
import type { AutocompleteCursor, ComposerSuggestion } from "./autocomplete"
import { composerSize } from "./composer.stylex"
import type { ComposerModel } from "./model"
import { popupPart } from "./popup"

const listLabels = { mention: "People", emoji: "Emoji", command: "Commands", thread: "Threads", threadNumber: "Threads" } as const

/** `cursor` is read once: the caller keys this view on it. */
export function AutocompletePopup(props: { model: ComposerModel; cursor: AutocompleteCursor }) {
  const autocomplete = () => props.model.autocomplete
  const listbox = createModel(() => props.cursor.listbox.passiveRoot)
  const popup = createModel(() => popupPart(props.model))
  return (
    <div ref={attach(popup)} popover="manual" {...stylex.attrs(styles.popup)}>
      <div
        ref={attach(listbox)}
        aria-label={autocomplete().kind.get() ? listLabels[autocomplete().kind.get()!] : "Suggestions"}
        {...stylex.attrs(styles.list)}
      >
        <For each={autocomplete().suggestions.get()} keyed={(row) => row.id}>
          {(row) => <SuggestionRow cursor={props.cursor} row={row()} />}
        </For>
      </div>
    </div>
  )
}

function SuggestionRow(props: { cursor: AutocompleteCursor; row: ComposerSuggestion }) {
  // Rows are keyed by id, so the id (and its option part) is fixed for this row.
  const option = createModel(() => props.cursor.listbox.option(props.row.id))
  const active = () => props.cursor.listbox.isActive(props.row.id).get()
  return (
    <div ref={attach(option)} {...sx(styles.row, active() && styles.rowActive)}>
      <Show
        when={props.row.avatar}
        fallback={
          <Show when={props.row.glyph}>
            <span aria-hidden="true" {...stylex.attrs(styles.glyph)}>
              {props.row.glyph}
            </span>
          </Show>
        }
      >
        {(avatar) => (
          // The row's title names it; the avatar is decoration here.
          <span aria-hidden="true" {...stylex.attrs(styles.avatar)}>
            <Avatar name={avatar().name} size="small" seed={avatar().seed} src={avatar().src} transparent={avatar().transparent} />
          </span>
        )}
      </Show>
      <span dir="auto" {...stylex.attrs(styles.title)}>
        {props.row.title}
      </span>
      <Show when={props.row.subtitle}>
        <span dir="auto" {...sx(styles.subtitle, active() && styles.subtitleActive)}>
          {props.row.subtitle}
        </span>
      </Show>
    </div>
  )
}

const styles = stylex.create({
  popup: {
    // The popover element's UA box, reset; the model's part writes the position.
    margin: 0,
    padding: space.xs,
    borderStyle: "none",
    boxSizing: "border-box",
    inlineSize: `min(${composerSize.suggestionsWidth}, var(--ui-available-width, 100vw))`,
    maxBlockSize: `min(${composerSize.suggestionsMaxHeight}, var(--ui-available-height, 50vh))`,
    overflowY: "auto",
    overscrollBehavior: "contain",
    color: color.label,
    fontFamily: font.familySystem,
    fontSize: font.sizeBody,
    backgroundColor: color.menuBackground,
    backdropFilter: "blur(24px) saturate(1.6)",
    borderRadius: radius.menu,
    boxShadow: shadow.menu,
    userSelect: "none",
  },
  list: { display: "flex", flexDirection: "column", gap: "1px", outline: "none" },
  row: {
    display: "flex",
    alignItems: "center",
    gap: space.md,
    minBlockSize: composerSize.suggestionRow,
    paddingInline: space.md,
    borderRadius: radius.menuItem,
    cursor: "default",
  },
  rowActive: {
    backgroundColor: color.selectedMenuItem,
    color: color.selectedMenuItemText,
  },
  avatar: { display: "inline-flex", flexShrink: 0 },
  glyph: { inlineSize: "20px", textAlign: "center", fontSize: font.sizeTitle3, flexShrink: 0 },
  title: {
    flexShrink: 1,
    minInlineSize: 0,
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
    fontWeight: font.weightMedium,
  },
  subtitle: {
    flexShrink: 2,
    minInlineSize: 0,
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
    color: color.secondaryLabel,
    fontSize: font.sizeCallout,
  },
  subtitleActive: { color: "inherit", opacity: 0.8 },
})
