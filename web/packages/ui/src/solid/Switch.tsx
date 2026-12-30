import { attach } from "@inline/reactive/solid"
import * as stylex from "@stylexjs/stylex"
import type { ToggleController } from "../toggle/controller"
import { color } from "../tokens/color.stylex"
import { motion } from "../tokens/motion.stylex"
import { radius } from "../tokens/radius.stylex"
import { space } from "../tokens/space.stylex"
import { shared, sx } from "./styles"

/** An on/off switch (`role="switch"`) with a visible label. */
export function Switch(props: { controller: ToggleController; label: string }) {
  const on = () => props.controller.pressed.get()
  return (
    <label {...sx(styles.row, props.controller.disabled.get() && styles.disabled)}>
      <button type="button" ref={attach(props.controller.root)} {...sx(styles.track, shared.focusRing, on() && styles.trackOn)}>
        <span {...sx(styles.thumb, on() && styles.thumbOn)} />
      </button>
      <span>{props.label}</span>
    </label>
  )
}

/** The same switch for a value kept elsewhere: it shows `on` and asks for the other with `onChange`. */
export function SwitchButton(props: { on: boolean; onChange: (on: boolean) => void; label: string; disabled?: boolean }) {
  return (
    <button
      type="button"
      role="switch"
      aria-label={props.label}
      aria-checked={props.on ? "true" : "false"}
      disabled={props.disabled}
      onClick={() => props.onChange(!props.on)}
      {...sx(styles.track, shared.focusRing, props.on && styles.trackOn, props.disabled && styles.disabled)}
    >
      <span {...sx(styles.thumb, props.on && styles.thumbOn)} />
    </button>
  )
}

const styles = stylex.create({
  row: { display: "inline-flex", alignItems: "center", gap: space.md, cursor: "default" },
  disabled: { opacity: 0.5 },
  track: {
    position: "relative",
    width: "32px",
    height: "18px",
    padding: 0,
    borderStyle: "none",
    borderRadius: radius.pill,
    backgroundColor: color.controlTrack,
    transitionProperty: "background-color",
    transitionDuration: motion.durationFast,
    flexShrink: 0,
  },
  trackOn: { backgroundColor: color.accent },
  thumb: {
    position: "absolute",
    top: "2px",
    insetInlineStart: "2px",
    width: "14px",
    height: "14px",
    borderRadius: radius.pill,
    backgroundColor: "#ffffff",
    boxShadow: "0 1px 2px rgb(0 0 0 / 0.25)",
    transitionProperty: "inset-inline-start",
    transitionDuration: motion.durationFast,
    transitionTimingFunction: motion.easeStandard,
  },
  thumbOn: { insetInlineStart: "16px" },
})
