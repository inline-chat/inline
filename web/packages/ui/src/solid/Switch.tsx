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
