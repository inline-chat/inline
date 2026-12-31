/**
 * The full emoji picker's view: search with the skin tone selector, the
 * virtualized grid, a preview line and the category bar. Renders
 * `EmojiPickerController`; every behavior is there. Only the rows that
 * intersect the viewport (plus two on each side) are in the DOM, positioned
 * by transform inside a spacer of the full height; a highlight move
 * updates the two rows involved.
 */

import { attach, createModel } from "@inline/reactive/solid"
import { IconButton, sx } from "@inline/ui/solid"
import { color } from "@inline/ui/tokens/color.stylex"
import { font } from "@inline/ui/tokens/font.stylex"
import { radius } from "@inline/ui/tokens/radius.stylex"
import { size } from "@inline/ui/tokens/size.stylex"
import { space } from "@inline/ui/tokens/space.stylex"
import * as stylex from "@stylexjs/stylex"
import { createMemo, For, Show } from "solid-js"
import { emojiTokens } from "./emoji.stylex"
import type { GridRow } from "./grid"
import type { EmojiPickerController, PickerItem } from "./picker"
import { SKIN_TONE_LABELS, SKIN_TONES } from "./tone"

type CellsRow = Extract<GridRow, { kind: "cells" }>

/**
 * `controller` is read once (its parts attach to this view's elements): a
 * caller with a new controller remounts it (`<Show keyed>`).
 */
export function EmojiPicker(props: { controller: EmojiPickerController }) {
  return (
    <div data-emoji-picker="" {...stylex.attrs(styles.root)}>
      <SearchBar controller={props.controller} />
      <GridArea controller={props.controller} />
      <PreviewLine controller={props.controller} />
      <TabBar controller={props.controller} />
    </div>
  )
}

/** The picker's box while its data loads, so the popover does not change size when it arrives. */
export function EmojiPickerPlaceholder() {
  return (
    <div data-emoji-picker="" aria-busy="true" {...stylex.attrs(styles.root)}>
      <div {...stylex.attrs(styles.searchBar)} />
      <div {...stylex.attrs(styles.scroller, styles.placeholder)}>Loading…</div>
      <div {...stylex.attrs(styles.preview)} />
      <div {...stylex.attrs(styles.tabs)} />
    </div>
  )
}

function SearchBar(props: { controller: EmojiPickerController }) {
  const tone = () => props.controller.skinTone.get()
  const sample = () => props.controller.toneSamples.find((entry) => entry.tone === tone())?.emoji ?? "✋"
  return (
    <div {...stylex.attrs(styles.searchBar)}>
      {/* The controller's `search` part listens to the field's input events and writes its value. */}
      <input ref={attach(props.controller.search)} type="search" placeholder="Search emoji" aria-label="Search emoji" {...stylex.attrs(styles.search)} />
      <Show
        when={props.controller.toneMenuOpen.get()}
        fallback={
          <IconButton
            label={`Skin tone: ${SKIN_TONE_LABELS[tone()]}`}
            aria-haspopup="true"
            aria-expanded="false"
            onClick={() => props.controller.openToneMenu()}
            icon={
              <span aria-hidden="true" {...stylex.attrs(styles.emojiText, styles.toneGlyph)}>
                {sample()}
              </span>
            }
          />
        }
      >
        <div role="radiogroup" aria-label="Skin tone" {...stylex.attrs(styles.tones)}>
          <For each={SKIN_TONES}>{(choice) => <ToneChoice controller={props.controller} tone={choice} />}</For>
        </div>
      </Show>
    </div>
  )
}

function ToneChoice(props: { controller: EmojiPickerController; tone: (typeof SKIN_TONES)[number] }) {
  // One choice per tone, never reused for another.
  const choice = createModel(() => props.controller.toneChoice(props.tone))
  const sample = () => props.controller.toneSamples.find((entry) => entry.tone === props.tone)?.emoji ?? "✋"
  return (
    <button ref={attach(choice)} type="button" aria-label={SKIN_TONE_LABELS[props.tone]} {...stylex.attrs(styles.toneChoice, styles.focusRing)}>
      <span aria-hidden="true" {...stylex.attrs(styles.emojiText, styles.toneGlyph)}>
        {sample()}
      </span>
    </button>
  )
}

function GridArea(props: { controller: EmojiPickerController }) {
  const layout = () => props.controller.layout.get()
  const range = () => props.controller.window.get()
  const sections = () => props.controller.sections.get()
  const rows = createMemo(() => layout().rows.slice(range().start, range().end))
  return (
    <div ref={attach(props.controller.grid)} {...stylex.attrs(styles.scroller, styles.focusRingInset)}>
      <Show when={props.controller.isEmpty.get()}>
        <div role="row" aria-rowindex={1} {...stylex.attrs(styles.emptyRow)}>
          <div role="gridcell">No Results</div>
        </div>
      </Show>
      <div role="presentation" {...sx(styles.spacer, dynamic.height(layout().height))}>
        {/* A key names one row of one kind, so a row never changes kind. */}
        <For each={rows()} keyed={(row) => row.key}>
          {(row, offset) => (
            <Show
              when={row().kind === "cells" ? (row() as CellsRow) : undefined}
              fallback={
                <HeaderRow
                  row={row()}
                  title={sections()[row().section]?.title ?? ""}
                  rowIndex={range().start + offset() + 1}
                  columns={layout().columns}
                  inset={props.controller.inset.get()}
                />
              }
            >
              {(cells) => (
                <CellRow
                  controller={props.controller}
                  row={cells()}
                  items={sections()[cells().section]?.items ?? none}
                  rowIndex={range().start + offset() + 1}
                  inset={props.controller.inset.get()}
                />
              )}
            </Show>
          )}
        </For>
      </div>
    </div>
  )
}

const none: readonly PickerItem[] = []

function HeaderRow(props: { row: GridRow; title: string; rowIndex: number; columns: number; inset: number }) {
  return (
    <div role="row" aria-rowindex={props.rowIndex} {...sx(styles.row, styles.headerRow, dynamic.place(props.row.top, props.inset))}>
      <div role="rowheader" aria-colspan={props.columns} {...stylex.attrs(styles.headerText)}>
        {props.title}
      </div>
    </div>
  )
}

function CellRow(props: {
  controller: EmojiPickerController
  row: CellsRow
  items: readonly PickerItem[]
  rowIndex: number
  inset: number
}) {
  // One signal per row: a highlight move updates the two rows involved.
  const highlight = createMemo(() => props.controller.rowHighlight(props.row.section, props.row.start, props.row.count))
  const highlighted = () => highlight().get()
  const cells = createMemo(() => props.items.slice(props.row.start, props.row.start + props.row.count))
  return (
    <div role="row" aria-rowindex={props.rowIndex} {...sx(styles.row, styles.cellRow, dynamic.place(props.row.top, props.inset))}>
      <For each={cells()} keyed={(item) => item.id}>
        {(item, offset) => (
          <div
            id={props.controller.cellId({ section: props.row.section, item: props.row.start + offset() })}
            role="gridcell"
            aria-colindex={offset() + 1}
            aria-selected={highlighted() === offset() ? "true" : "false"}
            aria-label={item().info.label}
            data-section={props.row.section}
            data-item={props.row.start + offset()}
            {...sx(styles.cell, styles.emojiText, highlighted() === offset() && styles.cellActive)}
          >
            {item().emoji}
          </div>
        )}
      </For>
    </div>
  )
}

function PreviewLine(props: { controller: EmojiPickerController }) {
  return (
    <div id={props.controller.previewId} {...stylex.attrs(styles.preview)}>
      <Show when={props.controller.preview.get()} fallback={<span {...stylex.attrs(styles.previewHint)}>Pick an emoji</span>}>
        {(item) => (
          <>
            <span aria-hidden="true" {...stylex.attrs(styles.emojiText, styles.previewGlyph)}>
              {item().emoji}
            </span>
            <span {...stylex.attrs(styles.previewName)}>{item().info.label}</span>
            <span dir="ltr" {...stylex.attrs(styles.previewCode)}>
              :{item().info.shortcode}:
            </span>
          </>
        )}
      </Show>
    </div>
  )
}

function TabBar(props: { controller: EmojiPickerController }) {
  const active = () => props.controller.activeTab.get()
  const stop = () => active() ?? 0
  return (
    <div ref={attach(props.controller.tabBar)} {...stylex.attrs(styles.tabs)}>
      <For each={props.controller.tabs}>
        {(tab) => (
          <IconButton
            label={tab.title}
            size="small"
            data-tab-index={tab.index}
            tabindex={tab.index === stop() ? 0 : -1}
            aria-current={active() === tab.index ? "true" : undefined}
            onClick={() => props.controller.selectTab(tab.index)}
            style={[styles.tab, active() === tab.index && styles.tabActive]}
            icon={
              <span aria-hidden="true" {...sx(styles.emojiText, styles.tabGlyph, active() === tab.index && styles.tabGlyphActive)}>
                {tab.glyph}
              </span>
            }
          />
        )}
      </For>
    </div>
  )
}

const dynamic = stylex.create({
  height: (height: number) => ({ blockSize: `${height}px` }),
  place: (top: number, inset: number) => ({ transform: `translateY(${top}px)`, paddingInline: `${inset}px` }),
})

const styles = stylex.create({
  root: {
    display: "flex",
    flexDirection: "column",
    inlineSize: `min(${emojiTokens.pickerWidth}, var(--ui-available-width, 100vw))`,
    maxInlineSize: "100%",
    color: color.label,
    fontFamily: font.familySystem,
    fontSize: font.sizeBody,
  },
  emojiText: {
    fontFamily: emojiTokens.fontFamily,
    fontVariantEmoji: "emoji",
    fontStyle: "normal",
    fontWeight: font.weightRegular,
    lineHeight: 1,
  },
  focusRing: {
    outline: { default: "none", ":focus-visible": `${size.focusRingWidth} solid ${color.focusRing}` },
    outlineOffset: "1px",
  },
  focusRingInset: {
    outline: { default: "none", ":focus-visible": `${size.focusRingWidth} solid ${color.focusRing}` },
    outlineOffset: `calc(-1 * ${size.focusRingWidth})`,
  },
  searchBar: {
    display: "flex",
    alignItems: "center",
    gap: space.sm,
    blockSize: emojiTokens.searchBar,
    paddingInline: space.lg,
    boxSizing: "border-box",
    borderBlockEndWidth: space.hairline,
    borderBlockEndStyle: "solid",
    borderBlockEndColor: color.separator,
    flexShrink: 0,
  },
  search: {
    flexGrow: 1,
    minInlineSize: 0,
    blockSize: size.controlSmall,
    paddingInline: space.md,
    boxSizing: "border-box",
    borderWidth: space.hairline,
    borderStyle: "solid",
    borderColor: color.controlBorder,
    borderRadius: radius.control,
    backgroundColor: color.textBackground,
    color: color.label,
    fontFamily: font.familySystem,
    fontSize: font.sizeBody,
    outline: { default: "none", ":focus-visible": `${size.focusRingWidth} solid ${color.focusRing}` },
    "::placeholder": { color: color.placeholderText },
  },
  tones: {
    display: "flex",
    gap: space.xxs,
    flexShrink: 0,
  },
  toneChoice: {
    display: "grid",
    placeItems: "center",
    inlineSize: emojiTokens.toneSwatch,
    blockSize: emojiTokens.toneSwatch,
    padding: 0,
    borderStyle: "none",
    borderRadius: radius.control,
    backgroundColor: { default: "transparent", ":hover": color.controlHover, ":is([aria-checked=true])": color.selectedContentBackground },
    cursor: "pointer",
  },
  toneGlyph: {
    fontSize: font.sizeHeadline,
  },
  scroller: {
    position: "relative",
    blockSize: emojiTokens.gridHeight,
    overflowY: "auto",
    overflowX: "hidden",
    overscrollBehavior: "contain",
    flexShrink: 0,
  },
  placeholder: {
    display: "grid",
    placeItems: "center",
    color: color.secondaryLabel,
  },
  spacer: {
    position: "relative",
    inlineSize: "100%",
  },
  emptyRow: {
    position: "absolute",
    insetInline: 0,
    insetBlockStart: "40%",
    textAlign: "center",
    color: color.secondaryLabel,
  },
  row: {
    position: "absolute",
    insetBlockStart: 0,
    insetInlineStart: 0,
    insetInlineEnd: 0,
    boxSizing: "border-box",
  },
  headerRow: {
    display: "flex",
    alignItems: "center",
    blockSize: emojiTokens.headerHeight,
  },
  headerText: {
    paddingInlineStart: space.xs,
    fontSize: font.sizeFootnote,
    fontWeight: font.weightSemibold,
    color: color.secondaryLabel,
  },
  cellRow: {
    display: "flex",
    gap: space.xxs,
  },
  cell: {
    display: "grid",
    placeItems: "center",
    inlineSize: emojiTokens.cell,
    blockSize: emojiTokens.cell,
    flexShrink: 0,
    borderRadius: emojiTokens.cellRadius,
    fontSize: emojiTokens.cellFont,
    cursor: "pointer",
    userSelect: "none",
  },
  cellActive: {
    backgroundColor: color.unemphasizedSelectedContentBackground,
    "@media (forced-colors: active)": { outline: `2px solid Highlight` },
  },
  preview: {
    // What the pointer is on: a finger is on nothing.
    display: { default: "flex", "@media (pointer: coarse)": "none" },
    alignItems: "center",
    gap: space.sm,
    blockSize: emojiTokens.previewBar,
    paddingInline: space.lg,
    boxSizing: "border-box",
    borderBlockStartWidth: space.hairline,
    borderBlockStartStyle: "solid",
    borderBlockStartColor: color.separator,
    flexShrink: 0,
    overflow: "hidden",
    whiteSpace: "nowrap",
  },
  previewGlyph: {
    fontSize: emojiTokens.previewFont,
  },
  previewName: {
    overflow: "hidden",
    textOverflow: "ellipsis",
    minInlineSize: 0,
  },
  previewCode: {
    color: color.secondaryLabel,
    fontSize: font.sizeFootnote,
    overflow: "hidden",
    textOverflow: "ellipsis",
    flexShrink: 1,
    minInlineSize: 0,
  },
  previewHint: {
    color: color.tertiaryLabel,
  },
  tabs: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-evenly",
    blockSize: emojiTokens.categoryBar,
    paddingInline: space.md,
    boxSizing: "border-box",
    borderBlockStartWidth: space.hairline,
    borderBlockStartStyle: "solid",
    borderBlockStartColor: color.separator,
    flexShrink: 0,
  },
  tab: {
    inlineSize: emojiTokens.categoryButton,
    blockSize: emojiTokens.categoryButton,
    borderRadius: radius.control,
  },
  tabActive: {
    backgroundColor: color.unemphasizedSelectedContentBackground,
  },
  tabGlyph: {
    fontSize: font.sizeCallout,
    filter: "grayscale(1)",
    opacity: 0.7,
  },
  tabGlyphActive: {
    filter: "none",
    opacity: 1,
  },
})
