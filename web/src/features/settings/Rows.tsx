/**
 * The building blocks of a settings page, laid out like the Mac app's
 * grouped forms: a section header over a rounded group of rows, each row a
 * title (and description) on the leading side and its control on the
 * trailing side, or stacked when the control is wide. Rows take their
 * titles from the catalog and register with the model so search can reveal them.
 */

import type { ReadSignal } from "@inline/reactive"
import { attach, createModel } from "@inline/reactive/solid"
import { color } from "@inline/ui/tokens/color.stylex"
import { font } from "@inline/ui/tokens/font.stylex"
import { motion } from "@inline/ui/tokens/motion.stylex"
import { radius } from "@inline/ui/tokens/radius.stylex"
import { size } from "@inline/ui/tokens/size.stylex"
import { space } from "@inline/ui/tokens/space.stylex"
import type { JSX } from "@solidjs/web"
import * as stylex from "@stylexjs/stylex"
import { sx } from "@inline/ui/solid"
import { children, createUniqueId, Show } from "solid-js"
import { itemSpec, type SettingsItemId } from "./catalog"
import { BoundToggle } from "./controls"
import type { SettingsModel } from "./settings-model"

/** `title`: only where it says more than the page's own title and the rows. `note`: a line under the group. */
export function Section(props: { title?: string; note?: string; children: JSX.Element }) {
  const id = createUniqueId()
  return (
    <section aria-labelledby={props.title ? id : undefined} {...stylex.attrs(styles.section)}>
      <Show when={props.title}>
        <h2 id={id} {...stylex.attrs(styles.sectionTitle)}>
          {props.title}
        </h2>
      </Show>
      <div {...stylex.attrs(styles.group)}>{props.children}</div>
      <Show when={props.note}>
        <p {...stylex.attrs(styles.sectionNote)}>{props.note}</p>
      </Show>
    </section>
  )
}

export type RowIds = { readonly titleId: string; readonly descriptionId: string | undefined }

export function Row(props: {
  model: SettingsModel
  item: SettingsItemId
  description?: JSX.Element
  /** The control. Gets the row's title and description IDs for `aria-labelledby` and `aria-describedby`. */
  control?: (ids: RowIds) => JSX.Element
  /** Put the control under the title (wide controls like the theme grid). */
  stacked?: boolean
  /** Content under the title and description, before a stacked control (status text). */
  children?: JSX.Element
}) {
  const id = createUniqueId()
  const titleId = `${id}-title`
  // Resolved once: it is tested, shown and decides the description ID.
  const description = children(() => props.description)
  const descriptionId = () => (description() ? `${id}-description` : undefined)
  return (
    <div
      ref={attach(props.model.row(props.item))}
      data-settings-item={props.item}
      {...sx(
        styles.row,
        !!props.stacked && styles.rowStacked,
        props.model.isHighlighted(props.item).get() && styles.rowHighlighted,
      )}
    >
      <div {...stylex.attrs(styles.text, !!props.stacked && styles.textStacked)}>
        <span id={titleId} {...stylex.attrs(styles.title)}>
          {itemSpec(props.item).title}
        </span>
        <Show when={description()}>
          <span id={descriptionId()} {...stylex.attrs(styles.description)}>
            {description()}
          </span>
        </Show>
        {props.children}
      </div>
      <Show when={props.control}>
        {(control) => (
          <div {...stylex.attrs(styles.control, !!props.stacked && styles.controlStacked)}>
            {control()({
              titleId,
              get descriptionId() {
                return descriptionId()
              },
            })}
          </div>
        )}
      </Show>
    </div>
  )
}

/** What search reveals when the account's own controls take a row's place (Bots, Other Devices). */
export function RowAnchor(props: { model: SettingsModel; item: SettingsItemId; children: JSX.Element }) {
  return (
    <div
      ref={attach(props.model.row(props.item))}
      data-settings-item={props.item}
      {...sx(styles.anchor, props.model.isHighlighted(props.item).get() && styles.rowHighlighted)}
    >
      {props.children}
    </div>
  )
}

/** An on/off switch over a setting's signal (kit `ToggleController`, `role="switch"`). */
export function SettingSwitch(props: {
  value: ReadSignal<boolean>
  onChange: (on: boolean) => void
  ids: RowIds
  /** May read signals. */
  disabled?: () => boolean
}) {
  // The setting's signal and `disabled` are fixed for the switch's life (one switch per row and setting).
  const bound = createModel(() => new BoundToggle(props.value, props.onChange, props.disabled))
  return (
    <button
      type="button"
      ref={attach(bound.toggle.root)}
      aria-labelledby={props.ids.titleId}
      aria-describedby={props.ids.descriptionId}
      {...sx(styles.track, bound.toggle.pressed.get() && styles.trackOn, bound.toggle.disabled.get() && styles.disabled)}
    >
      <span {...sx(styles.thumb, bound.toggle.pressed.get() && styles.thumbOn)} />
    </button>
  )
}

/** Plain secondary text in a row (a status, a value). */
export function Note(props: { children: JSX.Element; tone?: "normal" | "warning" | "strong"; live?: boolean }) {
  return (
    <span
      aria-live={props.live ? "polite" : undefined}
      {...stylex.attrs(styles.note, props.tone === "warning" && styles.noteWarning, props.tone === "strong" && styles.noteStrong)}
    >
      {props.children}
    </span>
  )
}

const styles = stylex.create({
  section: { display: "flex", flexDirection: "column", gap: space.sm },
  sectionTitle: {
    margin: 0,
    paddingInline: space.md,
    fontSize: font.sizeCallout,
    fontWeight: font.weightSemibold,
    color: color.secondaryLabel,
  },
  sectionNote: { margin: 0, paddingInline: space.md, fontSize: font.sizeCallout, color: color.secondaryLabel },
  group: {
    display: "flex",
    flexDirection: "column",
    borderRadius: radius.content,
    backgroundColor: color.textBackground,
    borderWidth: "1px",
    borderStyle: "solid",
    borderColor: color.separator,
    overflow: "hidden",
  },
  row: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: space.lg,
    minBlockSize: size.controlLarge,
    paddingBlock: space.md,
    paddingInline: space.lg,
    borderBlockStartWidth: { default: "1px", ":first-child": "0" },
    borderBlockStartStyle: "solid",
    borderBlockStartColor: color.separator,
    backgroundColor: "transparent",
    transitionProperty: "background-color",
    transitionDuration: motion.durationSlow,
    scrollMarginBlock: space.huge,
  },
  anchor: {
    borderRadius: radius.control,
    transitionProperty: "background-color",
    transitionDuration: motion.durationSlow,
    scrollMarginBlock: space.huge,
  },
  rowStacked: { flexDirection: "column", alignItems: "stretch", gap: space.md },
  rowHighlighted: { backgroundColor: color.unemphasizedSelectedContentBackground },
  // flexBasis is a width only in a side-by-side row; in a stacked (column) row it would become a 220px height.
  text: { display: "flex", flexDirection: "column", gap: space.xxs, minInlineSize: 0, flexGrow: 1, flexBasis: "220px" },
  textStacked: { flexGrow: 0, flexBasis: "auto" },
  title: { fontSize: font.sizeBody, color: color.label },
  description: { fontSize: font.sizeCallout, color: color.secondaryLabel },
  control: { display: "flex", alignItems: "center", gap: space.md, flexShrink: 0, flexWrap: "wrap" },
  // Stacked: the control takes the row's full width, so a wide control (the theme grid) lays out its own columns.
  controlStacked: { display: "block", flexShrink: 1, inlineSize: "100%", minInlineSize: 0 },
  note: { fontSize: font.sizeCallout, color: color.secondaryLabel },
  noteWarning: { color: color.orange },
  noteStrong: { color: color.label, fontWeight: font.weightMedium },
  // The switch, as the kit's Switch draws it, with the label kept on the row's leading side.
  track: {
    position: "relative",
    flexShrink: 0,
    inlineSize: "32px",
    blockSize: "18px",
    padding: 0,
    borderWidth: "1px",
    borderStyle: "solid",
    borderColor: color.controlBorder,
    borderRadius: radius.pill,
    backgroundColor: color.controlTrack,
    cursor: "default",
    transitionProperty: "background-color",
    transitionDuration: motion.durationFast,
    outline: { default: "none", ":focus-visible": `${size.focusRingWidth} solid ${color.focusRing}` },
    outlineOffset: "1px",
    // A finger may land anywhere in the row's height.
    "::before": { content: { default: null, "@media (pointer: coarse)": "''" }, position: "absolute", inset: "-13px" },
  },
  trackOn: { backgroundColor: color.accent, borderColor: color.accent },
  disabled: { opacity: 0.5 },
  thumb: {
    position: "absolute",
    insetBlockStart: "1px",
    insetInlineStart: "1px",
    inlineSize: "14px",
    blockSize: "14px",
    borderRadius: radius.pill,
    backgroundColor: color.onAccent,
    boxShadow: "0 1px 2px rgba(0, 0, 0, 0.3)",
    transitionProperty: "inset-inline-start",
    transitionDuration: motion.durationFast,
  },
  thumbOn: { insetInlineStart: "15px" },
})
