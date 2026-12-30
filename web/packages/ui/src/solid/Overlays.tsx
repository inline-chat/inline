/** Views for Popover and Dialog. */

import * as stylex from "@stylexjs/stylex"
import { attach } from "@inline/reactive/solid"
import type { JSX } from "@solidjs/web"
import { children, createMemo, Show } from "solid-js"
import type { DialogController } from "../dialog/controller"
import type { PopoverController } from "../popover/controller"
import { color } from "../tokens/color.stylex"
import { font } from "../tokens/font.stylex"
import { motion } from "../tokens/motion.stylex"
import { radius } from "../tokens/radius.stylex"
import { shadow } from "../tokens/shadow.stylex"
import { space } from "../tokens/space.stylex"
import { covered } from "../tokens/viewport.stylex"
import { IconButton } from "./Button"
import { CloseIcon } from "./icons"
import { shared } from "./styles"

/**
 * Popover content. Rendered always (hidden as a popover until open) so focus
 * can move into it the moment it opens. Attach `controller.trigger` to the
 * button that opens it.
 */
export function PopoverContent(props: { controller: PopoverController; children: JSX.Element; style?: stylex.StyleXStyles }) {
  return (
    <div ref={attach(props.controller.content)} popover="manual" {...stylex.attrs(shared.layerReset, styles.popover, props.style)}>
      {props.children}
    </div>
  )
}

export type DialogProps = {
  controller: DialogController
  title: string
  description?: string
  children?: JSX.Element
  /** Buttons, end aligned. */
  footer?: JSX.Element
  /** Show a close button in the header. Default true. */
  closeButton?: boolean
}

/**
 * A modal dialog on `<dialog>`. Rendered always (a closed dialog is
 * not displayed); mount it conditionally if its content is expensive.
 */
export function Dialog(props: DialogProps) {
  // Resolved once each, so testing for content does not create it twice; lazily, on the first read
  // (in the JSX below), because resolving in the body reads the children's own conditions untracked.
  // The memo holds the resolved children without reading them: it must not run again, and make them
  // all anew without their focus, when a part of them comes or goes.
  const bodyParts = createMemo(() => children(() => props.children), { lazy: true })
  const footerParts = createMemo(() => children(() => props.footer), { lazy: true })
  const body = () => bodyParts()()
  const footer = () => footerParts()()
  return (
    <dialog ref={attach(props.controller.content)} {...stylex.attrs(shared.layerReset, styles.dialog)}>
      <div ref={attach(props.controller.surface)} {...stylex.attrs(styles.surface)}>
        <header {...stylex.attrs(styles.header)}>
          <h2 ref={attach(props.controller.title)} {...stylex.attrs(styles.title)}>
            {props.title}
          </h2>
          <Show when={props.closeButton ?? true}>
            <IconButton label="Close" size="small" icon={<CloseIcon size={14} />} onClick={() => props.controller.close("button")} />
          </Show>
        </header>
        <Show when={props.description}>
          <p ref={attach(props.controller.description)} {...stylex.attrs(styles.description)}>
            {props.description}
          </p>
        </Show>
        <Show when={hasContent(body())}>
          <div {...stylex.attrs(styles.body)}>{body()}</div>
        </Show>
        <Show when={hasContent(footer())}>
          <footer {...stylex.attrs(styles.footer)}>{footer()}</footer>
        </Show>
      </div>
    </dialog>
  )
}

/** Whether resolved children render anything: nothing, false and empty strings get no wrapper. */
const hasContent = (value: unknown): boolean =>
  Array.isArray(value) ? value.some(hasContent) : value !== undefined && value !== null && value !== false && value !== ""

const fadeIn = stylex.keyframes({
  from: { opacity: 0 },
  to: { opacity: 1 },
})
const layerIn = stylex.keyframes({
  from: { opacity: 0, transform: "scale(0.98)" },
  to: { opacity: 1, transform: "scale(1)" },
})

const styles = stylex.create({
  popover: {
    position: "fixed",
    minWidth: "160px",
    maxWidth: "min(420px, var(--ui-available-width, 100vw))",
    maxHeight: "var(--ui-available-height, 80vh)",
    padding: space.lg,
    boxSizing: "border-box",
    backgroundColor: color.popoverBackground,
    backdropFilter: "blur(24px) saturate(1.6)",
    borderRadius: radius.popover,
    boxShadow: shadow.popover,
    outline: "none",
    animationName: layerIn,
    animationDuration: motion.durationFast,
    animationTimingFunction: motion.easeOut,
  },
  dialog: {
    // A modal `<dialog>` is centered by the browser's own `margin: auto`,
    // which the shared layer reset (written for positioned popovers) removes.
    margin: "auto",
    // Centered in what the keyboard leaves.
    insetBlockStart: covered.top,
    insetBlockEnd: covered.keyboard,
    // 16 px from each edge at any size: 32 px off both axes.
    inlineSize: "min(480px, calc(100vw - 32px))",
    maxInlineSize: "none",
    // Never taller than the viewport: the surface is held to the same bound and its body scrolls.
    maxBlockSize: `calc(100dvh - 32px - ${covered.keyboard})`,
    // Not the `background` shorthand: it loses to the browser's own `<dialog>` color in the build.
    backgroundColor: "transparent",
    // It may hold the focus when nothing in it can.
    outline: "none",
    "::backdrop": {
      backgroundColor: color.backdrop,
      animationName: fadeIn,
      animationDuration: motion.durationNormal,
    },
  },
  surface: {
    display: "flex",
    flexDirection: "column",
    gap: space.md,
    maxBlockSize: `calc(100dvh - 32px - ${covered.keyboard})`,
    minBlockSize: 0,
    padding: space.xl,
    boxSizing: "border-box",
    backgroundColor: color.dialogBackground,
    borderRadius: radius.dialog,
    boxShadow: shadow.dialog,
    animationName: layerIn,
    animationDuration: motion.durationNormal,
    animationTimingFunction: motion.easeOut,
  },
  header: { display: "flex", alignItems: "center", justifyContent: "space-between", gap: space.md, flexShrink: 0 },
  // The words of a question are not selected by the second press of the double click that asked it, nor by any other.
  title: { margin: 0, minInlineSize: 0, overflowWrap: "anywhere", userSelect: "none", fontSize: font.sizeTitle3, fontWeight: font.weightSemibold },
  description: { margin: 0, flexShrink: 0, overflowWrap: "anywhere", userSelect: "none", color: color.secondaryLabel },
  body: {
    display: "flex",
    flexDirection: "column",
    gap: space.md,
    flexGrow: 1,
    flexShrink: 1,
    minBlockSize: 0,
    // Room for a focus ring around a full-width control, which the scrolling edge would cut; takes no space.
    margin: `calc(-1 * ${space.xs})`,
    padding: space.xs,
    // overflow-block is not in Safari 17.5; in our horizontal writing mode block is y.
    overflowY: "auto",
    overscrollBehavior: "contain",
  },
  footer: { display: "flex", flexWrap: "wrap", justifyContent: "flex-end", gap: space.md, flexShrink: 0, marginBlockStart: space.sm },
})
