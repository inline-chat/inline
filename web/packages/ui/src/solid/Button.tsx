import * as stylex from "@stylexjs/stylex"
import { attach, createModel } from "@inline/reactive/solid"
import type { JSX } from "@solidjs/web"
import { omit, Show } from "solid-js"
import { combineParts, type Part } from "../foundations/parts"
import { TooltipController } from "../tooltip/controller"
import { color } from "../tokens/color.stylex"
import { font } from "../tokens/font.stylex"
import { motion } from "../tokens/motion.stylex"
import { radius } from "../tokens/radius.stylex"
import { shadow } from "../tokens/shadow.stylex"
import { size } from "../tokens/size.stylex"
import { space } from "../tokens/space.stylex"
import { shared } from "./styles"
import { TooltipContent } from "./Tooltip"

export type ButtonVariant = "primary" | "secondary" | "plain" | "destructive"
export type ButtonSize = "small" | "regular" | "large"

export type ButtonProps = Omit<JSX.ButtonHTMLAttributes<HTMLButtonElement>, "style" | "class" | "ref"> & {
  variant?: ButtonVariant
  size?: ButtonSize
  /** Shown before the label. */
  icon?: JSX.Element
  ref?: (element: HTMLButtonElement) => void
  style?: stylex.StyleXStyles
}

/** A push button. Defaults to `type="button"` so it never submits a form by accident. */
export function Button(props: ButtonProps) {
  const rest = omit(props, "variant", "size", "icon", "children", "style", "ref")
  return (
    <button
      type="button"
      {...rest}
      ref={props.ref}
      {...stylex.attrs(
        styles.base,
        shared.focusRing,
        sizes[props.size ?? "regular"],
        variants[props.variant ?? "secondary"],
        !!props.disabled && styles.disabled,
        props.style,
      )}
    >
      {props.icon}
      {props.children}
    </button>
  )
}

export type IconButtonProps = Omit<ButtonProps, "children" | "icon" | "variant" | "part"> & {
  /** The accessible name, also shown as the tooltip. */
  label: string
  icon: JSX.Element
  /** Another controller part for the same button, e.g. a menu trigger. Read once. */
  part?: Part
  /** Pressed state for toolbar toggles. */
  pressed?: boolean
  /** A shortcut hint shown in the tooltip after the label ("⌘K"), hidden from assistive technology. */
  shortcut?: string
  /**
   * `aria-keyshortcuts` for it ("Meta+K"): `ariaKeyShortcuts(combo)`. Not
   * derived from `shortcut` here, to keep the hint parser off the first frame.
   */
  keyshortcuts?: string
}

/** A mouse press that leaves focus where it is, as a toolbar button does on the Mac: the caret stays in the composer. */
export const keepFocus = (event: MouseEvent): void => event.preventDefault()

/** A square icon-only button with a tooltip that is its accessible name. A mouse press leaves focus alone. */
export function IconButton(props: IconButtonProps) {
  const rest = omit(props, "label", "icon", "part", "pressed", "shortcut", "keyshortcuts", "size", "style", "ref")
  const tooltip = createModel(() => new TooltipController())
  const trigger = createModel(() => (props.part ? combineParts(tooltip.trigger, props.part) : tooltip.trigger))
  return (
    <>
      <button
        type="button"
        aria-label={props.label}
        aria-pressed={props.pressed === undefined ? undefined : props.pressed ? "true" : "false"}
        aria-keyshortcuts={props.keyshortcuts}
        onMouseDown={keepFocus}
        {...rest}
        ref={[attach(trigger), props.ref]}
        {...stylex.attrs(
          styles.base,
          shared.focusRing,
          iconSizes[props.size ?? "regular"],
          variants.plain,
          props.pressed && styles.pressed,
          !!props.disabled && styles.disabled,
          props.style,
        )}
      >
        {props.icon}
      </button>
      <TooltipContent controller={tooltip}>
        {props.label}
        <Show when={props.shortcut}>
          <span aria-hidden="true" {...stylex.attrs(styles.tooltipShortcut)}>
            {props.shortcut}
          </span>
        </Show>
      </TooltipContent>
    </>
  )
}

const styles = stylex.create({
  tooltipShortcut: { marginInlineStart: space.md, color: color.secondaryLabel, letterSpacing: "0.04em" },
  base: {
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    gap: space.sm,
    boxSizing: "border-box",
    borderStyle: "none",
    borderRadius: radius.control,
    fontFamily: font.familySystem,
    fontWeight: font.weightRegular,
    lineHeight: 1,
    whiteSpace: "nowrap",
    cursor: "default",
    userSelect: "none",
    transitionProperty: "background-color, box-shadow, color",
    transitionDuration: motion.durationFast,
    transitionTimingFunction: motion.easeStandard,
    WebkitTapHighlightColor: "transparent",
  },
  pressed: {
    backgroundColor: color.controlPressed,
    color: color.accent,
  },
  disabled: {
    opacity: 0.45,
    pointerEvents: "none",
  },
})

const sizes = stylex.create({
  small: { height: size.controlSmall, paddingInline: space.md, fontSize: font.sizeCallout },
  regular: { height: size.control, paddingInline: space.lg, fontSize: font.sizeBody },
  large: { height: size.controlLarge, paddingInline: space.xl, fontSize: font.sizeTitle3 },
})

const iconSizes = stylex.create({
  small: { width: size.controlSmall, height: size.controlSmall, padding: 0 },
  regular: { width: size.control, height: size.control, padding: 0 },
  large: { width: size.controlLarge, height: size.controlLarge, padding: 0 },
})

const variants = stylex.create({
  primary: {
    backgroundColor: { default: color.accent, ":hover": color.accentHover, ":active": color.accentPressed },
    color: color.onAccent,
    fontWeight: font.weightMedium,
  },
  secondary: {
    backgroundColor: { default: color.control, ":active": color.controlPressed },
    color: color.controlText,
    boxShadow: shadow.control,
  },
  plain: {
    backgroundColor: { default: "transparent", ":hover": color.controlHover, ":active": color.controlPressed },
    color: color.controlText,
  },
  destructive: {
    backgroundColor: { default: color.destructive, ":active": color.red },
    color: color.onAccent,
    fontWeight: font.weightMedium,
  },
})
