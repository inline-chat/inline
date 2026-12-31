import * as stylex from "@stylexjs/stylex"
import { sx } from "./styles"
import type { JSX } from "@solidjs/web"
import { createUniqueId, omit, Show } from "solid-js"
import { color } from "../tokens/color.stylex"
import { font } from "../tokens/font.stylex"
import { motion } from "../tokens/motion.stylex"
import { radius } from "../tokens/radius.stylex"
import { size } from "../tokens/size.stylex"
import { space } from "../tokens/space.stylex"

export type TextFieldProps = Omit<JSX.InputHTMLAttributes<HTMLInputElement>, "style" | "class" | "size" | "ref"> & {
  label: string
  /** Hide the label visually; it stays the accessible name. */
  hideLabel?: boolean
  description?: string
  error?: string
  /**
   * Marks the field invalid without an inline error, for a feature that shows
   * its error elsewhere (a shared region). Sets `aria-invalid` and the invalid border.
   */
  invalid?: boolean
  /** Its form's action is running: it looks disabled and cannot be changed, but keeps the focus, which a disabled field would drop. */
  busy?: boolean
  /** IDs of elements outside the field that describe it, appended to `aria-describedby`. */
  describedBy?: string
  size?: "small" | "regular" | "large"
  ref?: JSX.Ref<HTMLInputElement>
  style?: stylex.StyleXStyles
}

/**
 * A labelled single-line text input. `dir="auto"` so user-written text
 * picks its own direction. Use `onInput` for typing and `onChange` for commits.
 */
export function TextField(props: TextFieldProps) {
  const rest = omit(props, "label", "hideLabel", "description", "error", "invalid", "busy", "describedBy", "size", "ref", "style")
  const id = createUniqueId()
  const descriptionId = `${id}-description`
  const errorId = `${id}-error`
  const describedBy = () =>
    [props.description ? descriptionId : null, props.error ? errorId : null, props.describedBy || null].filter(Boolean).join(" ") ||
    undefined
  const isInvalid = () => !!props.error || !!props.invalid
  return (
    <div {...stylex.attrs(styles.field, props.style)}>
      <label for={id} {...stylex.attrs(styles.label, !!props.hideLabel && styles.hidden)}>
        {props.label}
      </label>
      <input
        id={id}
        dir="auto"
        aria-invalid={isInvalid() ? "true" : undefined}
        aria-describedby={describedBy()}
        aria-disabled={props.busy ? "true" : undefined}
        readonly={props.busy}
        {...rest}
        ref={props.ref}
        {...sx(styles.input, sizes[props.size ?? "regular"], isInvalid() && styles.invalid, (props.busy || !!props.disabled) && styles.disabled)}
      />
      <Show when={props.description}>
        <span id={descriptionId} {...stylex.attrs(styles.description)}>
          {props.description}
        </span>
      </Show>
      <Show when={props.error}>
        <span id={errorId} {...stylex.attrs(styles.error)}>
          {props.error}
        </span>
      </Show>
    </div>
  )
}

export type TextAreaProps = Omit<JSX.TextareaHTMLAttributes<HTMLTextAreaElement>, "style" | "class" | "ref"> & {
  label: string
  busy?: boolean
  ref?: JSX.Ref<HTMLTextAreaElement>
}

/** `TextField` for a few lines. It grows with its text where the browser can. */
export function TextArea(props: TextAreaProps) {
  const rest = omit(props, "label", "busy", "ref")
  const id = createUniqueId()
  return (
    <div {...stylex.attrs(styles.field)}>
      <label for={id} {...stylex.attrs(styles.label)}>
        {props.label}
      </label>
      <textarea
        id={id}
        dir="auto"
        aria-disabled={props.busy ? "true" : undefined}
        readonly={props.busy}
        {...rest}
        ref={props.ref}
        {...sx(styles.input, styles.area, props.busy && styles.disabled)}
      />
    </div>
  )
}

const styles = stylex.create({
  field: { display: "flex", flexDirection: "column", flexGrow: 1, gap: space.xs, minWidth: 0 },
  label: { fontSize: font.sizeCallout, fontWeight: font.weightMedium, color: color.secondaryLabel },
  hidden: {
    position: "absolute",
    width: "1px",
    height: "1px",
    overflow: "hidden",
    clipPath: "inset(50%)",
    whiteSpace: "nowrap",
  },
  input: {
    boxSizing: "border-box",
    width: "100%",
    minWidth: 0,
    paddingInline: space.md,
    fontFamily: font.familySystem,
    color: color.label,
    backgroundColor: color.textBackground,
    borderWidth: "1px",
    borderStyle: "solid",
    borderColor: color.controlBorder,
    borderRadius: radius.control,
    outline: { default: "none", ":focus-visible": `${size.focusRingWidth} solid ${color.focusRing}` },
    outlineOffset: "0px",
    transitionProperty: "border-color",
    transitionDuration: motion.durationFast,
    "::placeholder": { color: color.placeholderText },
  },
  area: {
    paddingBlock: space.sm,
    fontSize: font.sizeBody,
    lineHeight: font.lineHeightBody,
    resize: "vertical",
    fieldSizing: "content",
    minHeight: "64px",
    maxHeight: "240px",
  },
  invalid: { borderColor: color.red },
  disabled: { opacity: 0.5 },
  description: { fontSize: font.sizeCallout, color: color.secondaryLabel },
  error: { fontSize: font.sizeCallout, color: color.red },
})

const sizes = stylex.create({
  small: { height: size.controlSmall, fontSize: { default: font.sizeCallout, "@media (pointer: coarse)": font.sizeBody } },
  regular: { height: size.control, fontSize: font.sizeBody },
  large: { height: size.controlLarge, fontSize: font.sizeTitle3 },
})
