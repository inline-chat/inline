/** Views for Toggle (button and switch), SplitView and the toast region. */

import * as stylex from "@stylexjs/stylex"
import { attach, createModel } from "@inline/reactive/solid"
import type { JSX } from "@solidjs/web"
import { createMemo, For, Show } from "solid-js"
import type { PaneSpec, SplitViewController } from "../split-view/controller"
import type { Toast, ToastQueue } from "../toast/controller"
import type { ToggleController } from "../toggle/controller"
import { color } from "../tokens/color.stylex"
import { font } from "../tokens/font.stylex"
import { layer } from "../tokens/layer.stylex"
import { motion } from "../tokens/motion.stylex"
import { radius } from "../tokens/radius.stylex"
import { shadow } from "../tokens/shadow.stylex"
import { size } from "../tokens/size.stylex"
import { space } from "../tokens/space.stylex"
import { Button } from "./Button"
import { CloseIcon } from "./icons"
import { shared, sx } from "./styles"

/** A two-state toolbar or segmented button (`aria-pressed`). */
export function ToggleButton(props: { controller: ToggleController; children: JSX.Element; label?: string }) {
  return (
    <button
      type="button"
      aria-label={props.label}
      ref={attach(props.controller.root)}
      {...sx(styles.toggle, shared.focusRing, props.controller.pressed.get() && styles.togglePressed)}
    >
      {props.children}
    </button>
  )
}

/** An on/off switch (`role="switch"`) with a visible label. */
export function Switch(props: { controller: ToggleController; label: string }) {
  const on = () => props.controller.pressed.get()
  return (
    <label {...sx(styles.switchRow, props.controller.disabled.get() && styles.disabled)}>
      <button type="button" ref={attach(props.controller.root)} {...sx(styles.switchTrack, shared.focusRing, on() && styles.switchOn)}>
        <span {...sx(styles.switchThumb, on() && styles.switchThumbOn)} />
      </button>
      <span>{props.label}</span>
    </label>
  )
}

/**
 * Panes side by side (or stacked) with draggable, keyboard-resizable
 * separators. `panes` is read once per change: its `content` elements are
 * created where the array is written, so keep signal reads out of that
 * expression (read them inside the pane's own components).
 */
export function SplitView(props: {
  controller: SplitViewController
  panes: ReadonlyArray<{ id: string; content: JSX.Element }>
  style?: stylex.StyleXStyles
}) {
  const panes = createMemo(() => props.panes)
  return (
    <div
      ref={attach(props.controller.root)}
      {...stylex.attrs(styles.split, props.controller.orientation === "vertical" && styles.splitVertical, props.style)}
    >
      <For each={panes()}>
        {(pane, index) => (
          <SplitPaneAndSeparator
            controller={props.controller}
            id={pane.id}
            index={index()}
            last={index() === panes().length - 1}
          >
            {pane.content}
          </SplitPaneAndSeparator>
        )}
      </For>
    </div>
  )
}

function SplitPaneAndSeparator(props: { controller: SplitViewController; id: string; index: number; last: boolean; children: JSX.Element }) {
  // Panes keep their place for the view's life, so the pane's id and its separator's index are read once.
  const pane = createModel(() => props.controller.pane(props.id))
  const separator = createModel(() => props.controller.separator(props.index))
  const flex = () => props.controller.isFlexible(props.id)
  const vertical = () => props.controller.orientation === "vertical"
  const paneSize = () => props.controller.size(props.id).get()
  return (
    <>
      <div
        ref={attach(pane)}
        {...sx(
          styles.pane,
          flex() ? styles.flexPane : vertical() ? dynamic.height(paneSize()) : dynamic.width(paneSize()),
          props.controller.isCollapsed(props.id).get() && styles.collapsed,
        )}
      >
        {props.children}
      </div>
      <Show when={!props.last}>
        <div ref={attach(separator)} {...sx(styles.separator, vertical() && styles.separatorVertical, shared.focusRing)} />
      </Show>
    </>
  )
}

/** The toast landmark. Mount one per window. */
export function ToastRegion(props: { queue: ToastQueue }) {
  const byId = createMemo(() => new Map(props.queue.visible.get().map((toast) => [toast.id, toast])))
  return (
    <section ref={attach(props.queue.region)} popover="manual" {...stylex.attrs(shared.layerReset, styles.region)}>
      <ol {...stylex.attrs(styles.toastList)}>
        {/* Keyed by id: a toast shown again under its id updates in place. */}
        <For each={props.queue.visible.get().map((toast) => toast.id)}>
          {(id) => <Show when={byId().get(id)}>{(toast) => <ToastView toast={toast()} queue={props.queue} />}</Show>}
        </For>
      </ol>
    </section>
  )
}

function ToastView(props: { toast: Toast; queue: ToastQueue }) {
  // The live element holds the text only, so a screen reader reads the title
  // and description once, without the buttons' names.
  return (
    <li {...stylex.attrs(styles.toast, toneStyles[props.toast.tone])}>
      <div role={props.toast.tone === "error" ? "alert" : "status"} aria-atomic="true" {...stylex.attrs(styles.toastText)}>
        <span {...stylex.attrs(styles.toastTitle)}>{props.toast.title}</span>
        <Show when={props.toast.description}>
          <span {...stylex.attrs(styles.toastDescription)}>{props.toast.description}</span>
        </Show>
      </div>
      <Show when={props.toast.action}>
        {(action) => (
          <Button
            size="small"
            style={styles.toastAction}
            onClick={() => {
              action().onAction()
              props.queue.dismiss(props.toast.id)
            }}
          >
            {action().label}
          </Button>
        )}
      </Show>
      <button
        type="button"
        aria-label="Dismiss"
        onClick={() => props.queue.dismiss(props.toast.id)}
        {...stylex.attrs(styles.toastClose, shared.focusRing)}
      >
        <CloseIcon size={12} />
      </button>
    </li>
  )
}

export type { PaneSpec }

const layerIn = stylex.keyframes({
  from: { opacity: 0, transform: "scale(0.98)" },
  to: { opacity: 1, transform: "scale(1)" },
})

const styles = stylex.create({
  toggle: {
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    gap: space.xs,
    height: size.control,
    minWidth: size.control,
    paddingInline: space.md,
    borderStyle: "none",
    borderRadius: radius.control,
    backgroundColor: { default: "transparent", ":hover": color.controlHover },
    color: color.controlText,
    fontFamily: font.familySystem,
    fontSize: font.sizeBody,
    cursor: "default",
  },
  togglePressed: {
    backgroundColor: { default: color.controlPressed, ":hover": color.controlPressed },
    color: color.accent,
  },
  switchRow: { display: "inline-flex", alignItems: "center", gap: space.md, cursor: "default" },
  disabled: { opacity: 0.5 },
  switchTrack: {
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
  switchOn: { backgroundColor: color.accent },
  switchThumb: {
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
  switchThumbOn: { insetInlineStart: "16px" },
  split: { display: "flex", flexDirection: "row", minWidth: 0, minHeight: 0, height: "100%" },
  splitVertical: { flexDirection: "column" },
  pane: { position: "relative", minWidth: 0, minHeight: 0, overflow: "hidden", flexShrink: 0 },
  flexPane: { flexGrow: 1, flexShrink: 1, flexBasis: 0 },
  collapsed: { visibility: "hidden" },
  separator: {
    position: "relative",
    zIndex: layer.resizer,
    flexShrink: 0,
    width: "1px",
    marginInline: "-3px",
    borderInlineWidth: "3px",
    borderInlineStyle: "solid",
    borderInlineColor: "transparent",
    backgroundClip: "padding-box",
    backgroundColor: color.separator,
    cursor: "col-resize",
    touchAction: "none",
  },
  separatorVertical: {
    width: "auto",
    height: "1px",
    marginInline: 0,
    borderInlineWidth: 0,
    marginBlock: "-3px",
    borderBlockWidth: "3px",
    borderBlockStyle: "solid",
    borderBlockColor: "transparent",
    cursor: "row-resize",
  },
  region: {
    // Placed by the queue: the container's (or window's) inline-end, block-end corner.
    position: "fixed",
    inset: "auto",
    insetBlockEnd: "var(--ui-toast-inset-block-end, 16px)",
    insetInlineEnd: "var(--ui-toast-inset-inline-end, 16px)",
    backgroundColor: "transparent",
    overflow: "visible",
  },
  // Newest last, nearest the corner, as on the Mac.
  toastList: { display: "flex", flexDirection: "column", alignItems: "flex-end", gap: space.md, margin: 0, padding: 0, listStyle: "none" },
  toast: {
    display: "flex",
    alignItems: "center",
    gap: space.md,
    inlineSize: "min(360px, var(--ui-toast-max-inline-size, calc(100vw - 32px)))",
    boxSizing: "border-box",
    paddingBlock: space.md,
    paddingInlineStart: space.lg,
    paddingInlineEnd: space.sm,
    backgroundColor: color.popoverBackground,
    backdropFilter: "blur(24px) saturate(1.6)",
    borderRadius: radius.popover,
    boxShadow: shadow.toast,
    borderInlineStartWidth: "3px",
    borderInlineStartStyle: "solid",
    animationName: layerIn,
    animationDuration: motion.durationNormal,
    animationTimingFunction: motion.easeOut,
  },
  toastText: { display: "flex", flexDirection: "column", gap: space.xxs, flexGrow: 1, minInlineSize: 0 },
  toastTitle: { fontWeight: font.weightMedium, overflowWrap: "anywhere" },
  // A long description wraps; it never widens the toast or hides behind the buttons.
  toastDescription: { color: color.secondaryLabel, fontSize: font.sizeCallout, overflowWrap: "anywhere", whiteSpace: "normal" },
  toastAction: { flexShrink: 0 },
  toastClose: {
    flexShrink: 0,
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    inlineSize: size.controlSmall,
    blockSize: size.controlSmall,
    borderStyle: "none",
    borderRadius: radius.control,
    backgroundColor: { default: "transparent", ":hover": color.controlHover },
    color: color.secondaryLabel,
  },
})

const toneStyles = stylex.create({
  neutral: { borderInlineStartColor: "transparent" },
  success: { borderInlineStartColor: color.green },
  warning: { borderInlineStartColor: color.orange },
  error: { borderInlineStartColor: color.red },
})

const dynamic = stylex.create({
  width: (value: number) => ({ width: `${value}px` }),
  height: (value: number) => ({ height: `${value}px` }),
})
