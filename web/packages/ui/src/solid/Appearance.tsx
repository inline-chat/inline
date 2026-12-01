/**
 * Appearance views: scopes that apply a theme to a subtree, and the settings
 * controls (appearance switch, theme swatches, text size stepper, and a
 * segmented control for the other choices). They render controller state and
 * call its setters; no effects. The document root is bound outside the view
 * layer by `startDocumentAppearance()` (see src/theme/README.md).
 */

import * as stylex from "@stylexjs/stylex"
import { attach } from "@inline/reactive/solid"
import type { JSX } from "@solidjs/web"
import { createUniqueId, For } from "solid-js"
import { THEME_IDS, THEME_TITLES, type ThemeId } from "../theme/catalog"
import type { AppearanceController } from "../theme/controller"
import {
  type Appearance,
  LINE_SPACING_STEPS,
  lineSpacingTitle,
  type MessageFont,
  type SidebarItemSize,
} from "../theme/settings"
import { themeScopeClassName } from "../theme/stylex-binding"
import { color } from "../tokens/color.stylex"
import { font } from "../tokens/font.stylex"
import { motion } from "../tokens/motion.stylex"
import { radius } from "../tokens/radius.stylex"
import { size } from "../tokens/size.stylex"
import { space } from "../tokens/space.stylex"
import { Button } from "./Button"

/** A subtree with the controller's live settings applied (a settings preview). */
export function AppearanceScope(props: { controller: AppearanceController; children: JSX.Element }) {
  return (
    <div ref={attach<HTMLDivElement>(props.controller)} {...stylex.attrs(styles.scope)}>
      {props.children}
    </div>
  )
}

/** A subtree with a fixed theme and appearance, whatever the document uses. */
export function ThemeScope(props: { theme: ThemeId; appearance: Appearance; children: JSX.Element; style?: stylex.StyleXStyles }) {
  const scoped = () => stylex.attrs(styles.scope, props.style)
  return (
    <div
      data-theme={props.theme}
      data-appearance={props.appearance}
      class={[scoped().class, themeScopeClassName(props.theme, props.appearance)]}
      style={scoped().style}
    >
      {props.children}
    </div>
  )
}

export type SegmentOption<T extends string | number> = { value: T; label: string }

/**
 * One choice among a few, as a native radio group styled as a segmented
 * control: arrow keys, labels and form semantics come from the platform.
 */
export function SegmentedControl<T extends string | number>(props: {
  label: string
  options: readonly SegmentOption<T>[]
  value: T
  onChange: (value: T) => void
}) {
  const name = createUniqueId()
  return (
    <div role="radiogroup" aria-label={props.label} {...stylex.attrs(styles.segmented)}>
      <For each={props.options}>
        {(option) => (
          <label {...stylex.attrs(styles.segment, option.value === props.value && styles.segmentChecked)}>
            <input
              type="radio"
              name={name}
              checked={option.value === props.value}
              onChange={() => props.onChange(option.value)}
              {...stylex.attrs(styles.radio)}
            />
            {option.label}
          </label>
        )}
      </For>
    </div>
  )
}

const APPEARANCE_OPTIONS: readonly SegmentOption<Appearance>[] = [
  { value: "light", label: "Light" },
  { value: "dark", label: "Dark" },
  { value: "system", label: "Auto" },
]

/** Light, Dark, Auto, in the Mac app's order. */
export function AppearanceSwitch(props: { controller: AppearanceController }) {
  return (
    <SegmentedControl
      label="Appearance"
      options={APPEARANCE_OPTIONS}
      value={props.controller.appearance.get()}
      onChange={(value) => props.controller.setAppearance(value)}
    />
  )
}

/** Every theme as a swatch drawn with its own tokens, in the appearance in effect. */
export function ThemeSwatchGrid(props: { controller: AppearanceController }) {
  const selected = () => props.controller.theme.get()
  const name = createUniqueId()
  return (
    <div role="radiogroup" aria-label="Theme" {...stylex.attrs(styles.swatchGrid)}>
      <For each={THEME_IDS}>
        {(theme) => (
          <label {...stylex.attrs(styles.swatchItem)}>
            <input
              type="radio"
              name={name}
              checked={theme === selected()}
              onChange={() => props.controller.setTheme(theme)}
              {...stylex.attrs(styles.radio)}
            />
            <ThemeScope
              theme={theme}
              appearance={props.controller.resolvedAppearance.get()}
              style={[styles.swatch, theme === selected() && styles.swatchSelected]}
            >
              <span {...stylex.attrs(styles.swatchSidebar)} />
              <span {...stylex.attrs(styles.swatchBubbles)}>
                <span {...stylex.attrs(styles.swatchOther)} />
                <span {...stylex.attrs(styles.swatchOwn)} />
              </span>
            </ThemeScope>
            <span {...stylex.attrs(styles.swatchTitle)}>{THEME_TITLES[theme]}</span>
          </label>
        )}
      </For>
    </div>
  )
}

/** Smaller, the size, bigger, and reset: the View menu's text size commands. */
export function TextSizeStepper(props: { controller: AppearanceController }) {
  return (
    <div role="group" aria-label="Message text size" {...stylex.attrs(styles.stepper)}>
      <Button
        size="small"
        aria-label="Make Text Smaller"
        disabled={!props.controller.canDecreaseTextSize.get()}
        onClick={() => props.controller.decreaseTextSize()}
      >
        <span aria-hidden="true" {...stylex.attrs(styles.smallA)}>
          A
        </span>
      </Button>
      <output aria-live="polite" {...stylex.attrs(styles.stepperValue)}>
        {props.controller.textSize.get()} pt
      </output>
      <Button
        size="small"
        aria-label="Make Text Bigger"
        disabled={!props.controller.canIncreaseTextSize.get()}
        onClick={() => props.controller.increaseTextSize()}
      >
        <span aria-hidden="true" {...stylex.attrs(styles.largeA)}>
          A
        </span>
      </Button>
      <Button
        size="small"
        variant="plain"
        disabled={props.controller.isDefaultTextSize.get()}
        onClick={() => props.controller.resetTextSize()}
      >
        Normal Size
      </Button>
    </div>
  )
}

const LINE_SPACING_OPTIONS = LINE_SPACING_STEPS.map((value) => ({ value, label: lineSpacingTitle(value) }))
const SIDEBAR_OPTIONS: readonly SegmentOption<SidebarItemSize>[] = [
  { value: "compact", label: "Compact" },
  { value: "standard", label: "Standard" },
]
const FONT_OPTIONS: readonly SegmentOption<MessageFont>[] = [
  { value: "system", label: "System" },
  { value: "monospace", label: "Monospace" },
]

/** The steps, plus a stored value that is not one of them (from an older version or another client). */
const lineSpacingOptions = (value: number): readonly SegmentOption<number>[] =>
  LINE_SPACING_OPTIONS.some((o) => o.value === value)
    ? LINE_SPACING_OPTIONS
    : [...LINE_SPACING_OPTIONS, { value, label: lineSpacingTitle(value) }].sort((a, b) => a.value - b.value)

export function LineSpacingControl(props: { controller: AppearanceController }) {
  return (
    <SegmentedControl
      label="Line spacing"
      options={lineSpacingOptions(props.controller.lineSpacing.get())}
      value={props.controller.lineSpacing.get()}
      onChange={(next) => props.controller.setLineSpacing(next)}
    />
  )
}

export function SidebarItemSizeControl(props: { controller: AppearanceController }) {
  return (
    <SegmentedControl
      label="Sidebar item size"
      options={SIDEBAR_OPTIONS}
      value={props.controller.sidebarItemSize.get()}
      onChange={(value) => props.controller.setSidebarItemSize(value)}
    />
  )
}

export function MessageFontControl(props: { controller: AppearanceController }) {
  return (
    <SegmentedControl
      label="Message font"
      options={FONT_OPTIONS}
      value={props.controller.messageFont.get()}
      onChange={(value) => props.controller.setMessageFont(value)}
    />
  )
}

const styles = stylex.create({
  scope: { color: color.label, backgroundColor: color.windowBackground },
  segmented: {
    display: "inline-flex",
    padding: "2px",
    gap: "2px",
    borderRadius: radius.control,
    backgroundColor: color.controlTrack,
  },
  segment: {
    position: "relative",
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    minHeight: size.controlSmall,
    paddingInline: space.md,
    borderRadius: radius.small,
    fontFamily: font.familySystem,
    fontSize: font.sizeCallout,
    color: color.controlText,
    cursor: "default",
    userSelect: "none",
    transitionProperty: "background-color",
    transitionDuration: motion.durationFast,
    backgroundColor: { default: "transparent", ":hover": color.controlHover },
    outline: { default: "none", ":has(:focus-visible)": `${size.focusRingWidth} solid ${color.focusRing}` },
  },
  segmentChecked: {
    backgroundColor: { default: color.control, ":hover": color.control },
    boxShadow: `0 0 0 0.5px ${color.controlBorder}`,
  },
  // The native radio stays in the tree for keyboard and assistive technology; the label is its visual.
  radio: {
    position: "absolute",
    inset: 0,
    margin: 0,
    opacity: 0,
    cursor: "default",
  },
  swatchGrid: {
    display: "grid",
    gridTemplateColumns: "repeat(auto-fill, minmax(84px, 1fr))",
    gap: space.lg,
  },
  swatchItem: {
    position: "relative",
    display: "flex",
    flexDirection: "column",
    alignItems: "center",
    gap: space.xs,
    fontSize: font.sizeCallout,
    color: color.label,
    borderRadius: radius.control,
    outline: { default: "none", ":has(:focus-visible)": `${size.focusRingWidth} solid ${color.focusRing}` },
    outlineOffset: "2px",
  },
  swatch: {
    display: "flex",
    width: "100%",
    height: "52px",
    overflow: "hidden",
    borderRadius: radius.control,
    boxShadow: `0 0 0 1px ${color.separator}`,
  },
  swatchSelected: { boxShadow: `0 0 0 2px ${color.accent}` },
  swatchSidebar: { width: "28%", backgroundColor: color.sidebarBackground },
  swatchBubbles: {
    display: "flex",
    flexDirection: "column",
    justifyContent: "center",
    gap: "4px",
    flexGrow: 1,
    paddingInline: "6px",
  },
  swatchOther: { width: "60%", height: "9px", borderRadius: radius.pill, backgroundColor: color.secondaryBubble },
  swatchOwn: {
    width: "55%",
    height: "9px",
    marginInlineStart: "auto",
    borderRadius: radius.pill,
    backgroundColor: color.bubble,
  },
  swatchTitle: { color: color.secondaryLabel },
  stepper: { display: "inline-flex", alignItems: "center", gap: space.sm },
  stepperValue: {
    minWidth: "44px",
    textAlign: "center",
    fontSize: font.sizeCallout,
    fontVariantNumeric: "tabular-nums",
    color: color.secondaryLabel,
  },
  smallA: { fontSize: "10px", fontWeight: font.weightSemibold },
  largeA: { fontSize: "15px", fontWeight: font.weightSemibold },
})
