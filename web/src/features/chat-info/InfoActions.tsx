/**
 * The row of buttons under a page's name (Mac `PeerInfoActionRow`): up to
 * four tiles of one width, a symbol over a word. They fill a narrow page and
 * never grow wider than four of them need.
 */

import type { ContextMenuController } from "@inline/ui"
import { ContextMenuArea, sx } from "@inline/ui/solid"
import { color } from "@inline/ui/tokens/color.stylex"
import { font } from "@inline/ui/tokens/font.stylex"
import { size } from "@inline/ui/tokens/size.stylex"
import type { JSX } from "@solidjs/web"
import * as stylex from "@stylexjs/stylex"
import { For, Show } from "solid-js"

export type InfoActionId = "open" | "search" | "notifications" | "follow" | "add"

/** A button of the row, in the Mac's words. */
export type InfoAction = {
  readonly id: InfoActionId
  readonly label: string
  /** A smaller line under it: what the chat does now, when the button's word does not say it. */
  readonly detail?: string
  readonly help: string
  /** Orange: muted. */
  readonly highlighted?: boolean
  /** For a button that stays pressed. */
  readonly on?: boolean
  /** What it changes is not here yet. */
  readonly disabled?: boolean
}

/** `notificationMenu`: every notification choice, from a right click or a long press on Mute. */
export function InfoActions(props: { actions: readonly InfoAction[]; onAction: (id: InfoActionId) => void; notificationMenu?: ContextMenuController }) {
  const tile = (action: () => InfoAction) => (
    <button
      type="button"
      title={action().help}
      aria-pressed={action().on === undefined ? undefined : action().on ? "true" : "false"}
      disabled={action().disabled}
      onClick={() => props.onAction(action().id)}
      {...sx(styles.tile, !!action().highlighted && styles.highlighted)}
    >
      <ActionIcon action={action()} />
      <span {...stylex.attrs(styles.words)}>
        <span {...stylex.attrs(styles.label)}>{action().label}</span>
        <Show when={action().detail}>
          <span {...stylex.attrs(styles.detail)}>{action().detail}</span>
        </Show>
      </span>
    </button>
  )
  return (
    <div role="group" aria-label="Actions" {...stylex.attrs(styles.row)}>
      {/* By ID, so a button that changes its word keeps its element and the focus. */}
      <For each={props.actions} keyed={(action) => action.id}>
        {(action) => (
          <Show when={action().id === "notifications" && props.notificationMenu} fallback={<div {...stylex.attrs(styles.place)}>{tile(action)}</div>}>
            <ContextMenuArea controller={props.notificationMenu!} style={styles.place}>
              {tile(action)}
            </ContextMenuArea>
          </Show>
        )}
      </For>
    </div>
  )
}

const paths: Record<InfoActionId, () => JSX.Element> = {
  open: () => <path d="M8 2.6c3.4 0 6 2.2 6 5s-2.6 5-6 5c-.7 0-1.4-.1-2-.3-.8.6-2 1.1-3.3 1.1.6-.7 1-1.5 1-2.3C2.6 10.2 2 9 2 7.6c0-2.8 2.6-5 6-5Z" />,
  search: () => (
    <>
      <circle cx="7" cy="7" r="4.3" />
      <path d="m10.2 10.2 3.3 3.3" />
    </>
  ),
  notifications: () => <path d="M4 7a4 4 0 0 1 8 0v2.6l1.4 2H2.6L4 9.6V7zM6.6 13.4a1.6 1.6 0 0 0 2.8 0" />,
  follow: () => (
    <>
      <circle cx="8" cy="8" r="5.8" />
      <path d="M8 5.4v5.2M5.4 8h5.2" />
    </>
  ),
  add: () => (
    <>
      <circle cx="6.8" cy="5.2" r="2.5" />
      <path d="M2 13.2c.2-2.6 2.2-4.1 4.8-4.1 1 0 1.9.2 2.7.6M12 9.6v4.6M9.7 11.9h4.6" />
    </>
  ),
}

/** Following and muted are filled, as the Mac's symbols. */
function ActionIcon(props: { action: InfoAction }) {
  return (
    <svg width="18" height="18" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <Show
        when={props.action.on}
        fallback={
          <>
            {paths[props.action.id]()}
            <Show when={props.action.highlighted}>
              <path d="M2.5 2.5l11 11" />
            </Show>
          </>
        }
      >
        <circle cx="8" cy="8" r="6.5" fill="currentColor" stroke="none" />
        <path d="m5.2 8.2 2 2 3.6-4.2" stroke={color.windowBackground} />
      </Show>
    </svg>
  )
}

const styles = stylex.create({
  row: { display: "flex", justifyContent: "center", gap: "8px", inlineSize: "100%" },
  place: { display: "flex", flexGrow: 1, flexBasis: 0, minInlineSize: 0, maxInlineSize: "104px" },
  tile: {
    display: "flex",
    flexDirection: "column",
    alignItems: "center",
    justifyContent: "center",
    gap: "4px",
    boxSizing: "border-box",
    inlineSize: "100%",
    minBlockSize: "54px",
    paddingInline: "4px",
    paddingBlock: "4px",
    borderWidth: 0,
    borderRadius: "10px",
    backgroundColor: `color-mix(in srgb, ${color.quaternaryLabel} 55%, transparent)`,
    color: color.accent,
    fontFamily: "inherit",
    cursor: "default",
    userSelect: "none",
    opacity: { default: 1, ":active": 0.55, ":disabled": 0.4 },
    transitionProperty: "opacity",
    transitionDuration: "120ms",
    outline: { default: "none", ":focus-visible": `${size.focusRingWidth} solid ${color.focusRing}` },
    outlineOffset: "1px",
  },
  highlighted: { color: color.orange },
  words: { display: "flex", flexDirection: "column", alignItems: "center", maxInlineSize: "100%" },
  label: {
    maxInlineSize: "100%",
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
    fontSize: "11.5px",
    fontWeight: font.weightMedium,
    lineHeight: "14px",
  },
  detail: { color: color.secondaryLabel, fontSize: "10px", lineHeight: "12px" },
})
