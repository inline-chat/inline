/**
 * The buttons a message shows while the pointer or the keyboard is on it
 * (Mac `MessageQuickActionsView`). Not part of the first download: rows get
 * them through `MessageRowContext.quickActions` once the content code is
 * there. State lives in `MessageActionsController` (actions.ts).
 */

import * as stylex from "@stylexjs/stylex"
import type { MessageRowId } from "@inline/core-protocol"
import type { Rect } from "@inline/ui"
import { IconButton, sx } from "@inline/ui/solid"
import { color } from "@inline/ui/tokens/color.stylex"
import { layer } from "@inline/ui/tokens/layer.stylex"
import { radius } from "@inline/ui/tokens/radius.stylex"
import { space } from "@inline/ui/tokens/space.stylex"
import { For } from "solid-js"
import { ActionIcon } from "./action-icons"
import { type MessageActionsController, QUICK_ACTION_ATTRIBUTE, quickActions } from "./actions"

const rectOf = (element: Element): Rect => {
  const rect = element.getBoundingClientRect()
  return { x: rect.x, y: rect.y, width: rect.width, height: rect.height }
}

export type QuickActionsProps = {
  rowId: MessageRowId
  controller: MessageActionsController
  /** The bubble's side. */
  side: "start" | "end"
  /** An avatar stands before the bubble. */
  inset: boolean
}

/**
 * The quick actions of one row: the row's actions marked `quick`, then "More Actions", which opens the row's menu at
 * the button. A second click on Add Reaction or More Actions closes what it
 * opened. Rendered in the bubble and placed beside it at its first line,
 * so showing it never moves layout. In a narrow pane, where a wide bubble
 * leaves no room, it stands on the bubble's top edge at the end instead.
 * On a message taller than the list it stays in sight.
 */
export function QuickActions(props: QuickActionsProps) {
  const openMore = (event: MouseEvent & { currentTarget: HTMLButtonElement }) => {
    // `detail` is 0 for a click from the keyboard (Enter or Space).
    props.controller.openMenu(props.rowId, rectOf(event.currentTarget), { keyboard: event.detail === 0, button: event.currentTarget })
  }
  return (
    <div {...sx(styles.place, props.side === "end" ? styles.beforeBubble : props.inset ? styles.afterBubbleInset : styles.afterBubble)}>
      <div role="toolbar" aria-label="Message actions" {...stylex.attrs(styles.capsule, props.side === "end" && styles.atEnd)}>
        <For each={quickActions(props.controller.actionsFor(props.rowId))} keyed={(action) => action.id}>
          {(action) => (
            <IconButton
              size="small"
              label={action().label}
              icon={<ActionIcon icon={action().icon} />}
              disabled={!action().enabled}
              {...{ [QUICK_ACTION_ATTRIBUTE]: action().id }}
              style={styles.button}
              onClick={(event) => props.controller.runQuick(props.rowId, action(), rectOf(event.currentTarget), event.currentTarget)}
            />
          )}
        </For>
        <IconButton
          size="small"
          label="More Actions"
          aria-haspopup="menu"
          icon={<ActionIcon icon="more" />}
          {...{ [QUICK_ACTION_ATTRIBUTE]: "more" }}
          style={styles.button}
          onClick={openMore}
        />
      </div>
    </div>
  )
}

/** From this list width there is room beside the widest bubble. */
const ROOMY = "@container (min-width: 600px)"
const CAPSULE = "74px" // Three 22 px buttons, 2 px around and between them (`MessageQuickActionsView`).
const BESIDE = "calc(100% + 6px)"
const SIDE = "16px" // The rows' side padding, and
const AVATAR = "38px" // the avatar's column before an incoming bubble (`MessageRowView`).

const styles = stylex.create({
  // As tall as the bubble, for the capsule to stay in sight along it.
  place: {
    position: "absolute",
    zIndex: layer.raised,
    insetBlockStart: { default: "-13px", [ROOMY]: "2px" },
    insetBlockEnd: 0,
    inlineSize: CAPSULE,
    pointerEvents: "none",
  },
  // Beside the bubble, or as far as the list goes.
  afterBubble: { insetInlineStart: `min(${BESIDE}, calc(100cqi - 2 * ${SIDE} - ${CAPSULE}))` },
  afterBubbleInset: { insetInlineStart: `min(${BESIDE}, calc(100cqi - 2 * ${SIDE} - ${AVATAR} - ${CAPSULE}))` },
  beforeBubble: { insetInlineEnd: `min(${BESIDE}, calc(100cqi - 2 * ${SIDE} - ${CAPSULE}))` },
  capsule: {
    position: "sticky",
    insetBlockStart: space.sm,
    // Next to the bubble, also with fewer buttons.
    inlineSize: "fit-content",
    pointerEvents: "auto",
    display: "flex",
    alignItems: "center",
    gap: space.xxs,
    padding: space.xxs,
    blockSize: "26px",
    boxSizing: "border-box",
    borderRadius: radius.pill,
    backgroundColor: color.popoverBackground,
    boxShadow: `0 0 0 0.5px ${color.layerBorder}, 0 2px 8px light-dark(rgb(0 0 0 / 0.1), rgb(0 0 0 / 0.4))`,
    color: color.secondaryLabel,
    userSelect: "none",
    outline: { default: null, "@media (forced-colors: active)": "1px solid CanvasText" },
  },
  atEnd: { marginInlineStart: "auto" },
  button: {
    borderRadius: radius.pill,
    color: color.secondaryLabel,
  },
})
