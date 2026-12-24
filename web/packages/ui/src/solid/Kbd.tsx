import * as stylex from "@stylexjs/stylex"
import { For } from "solid-js"
import { color } from "../tokens/color.stylex"
import { font } from "../tokens/font.stylex"
import { radius } from "../tokens/radius.stylex"
import { space } from "../tokens/space.stylex"

/** A key or chord, e.g. <Kbd keys={["⌘", "K"]} />. */
export function Kbd(props: { keys: readonly string[]; label?: string }) {
  return (
    <kbd aria-label={props.label} {...stylex.attrs(styles.group)}>
      <For each={props.keys} keyed={false}>
        {(key) => <kbd {...stylex.attrs(styles.key)}>{key()}</kbd>}
      </For>
    </kbd>
  )
}

const styles = stylex.create({
  group: { display: "inline-flex", gap: space.xxs, fontFamily: "inherit" },
  key: {
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    minWidth: "18px",
    height: "18px",
    paddingInline: space.xs,
    boxSizing: "border-box",
    fontFamily: font.familySystem,
    fontSize: font.sizeSubheadline,
    color: color.secondaryLabel,
    backgroundColor: color.controlHover,
    borderRadius: radius.small,
    boxShadow: `inset 0 -1px 0 ${color.separator}`,
  },
})
