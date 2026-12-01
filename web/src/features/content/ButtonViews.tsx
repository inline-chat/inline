/**
 * Bot buttons (Mac `MessageActionRowsView`): rows of equal-width buttons, and
 * the same button for agent cards. A plain `openUrl` web link is an anchor
 * from the link allowlist; everything else calls `onAction`. A button the
 * viewer cannot use is disabled, with its reason shown under it.
 */

import * as stylex from "@stylexjs/stylex"
import type { ButtonModel, ButtonRowsModel } from "@inline/chat-ui"
import { Progress, sx } from "@inline/ui/solid"
import { color } from "@inline/ui/tokens/color.stylex"
import { font } from "@inline/ui/tokens/font.stylex"
import { radius } from "@inline/ui/tokens/radius.stylex"
import { space } from "@inline/ui/tokens/space.stylex"
import { createMemo, createUniqueId, For, Match, Show, Switch } from "solid-js"
import { type ButtonPresentation, presentButton } from "./buttons"
import { ExternalIcon } from "./icons"
import type { RowContent } from "./row-content"

const linkOf = (presentation: ButtonPresentation) => (presentation.kind === "link" ? presentation.link : undefined)
const reasonOf = (presentation: ButtonPresentation) => (presentation.kind === "disabled" ? presentation.reason : undefined)

export function ActionButton(props: { button: ButtonModel; ctx: RowContent; grow?: boolean }) {
  const presentation = createMemo(() => presentButton(props.button, props.ctx.env.canUse))
  const pending = () => props.ctx.runner.isPending(props.button.actionId).get()
  const reasonId = createUniqueId()
  const look = () => [styles.button, toneStyles[props.button.style], !!props.grow && styles.grow]
  return (
    <Switch
      fallback={
        <button
          type="button"
          aria-busy={pending() ? "true" : undefined}
          disabled={!props.ctx.env.handlers.onAction}
          onClick={() => {
            const onAction = props.ctx.env.handlers.onAction
            if (!onAction) return
            const button = props.button
            props.ctx.runner.run(button, () => onAction({ rowId: props.ctx.rowId, button }))
          }}
          {...sx(...look(), !props.ctx.env.handlers.onAction && styles.disabled)}
        >
          {pending() && <Progress variant="spinner" label="Waiting for the bot" />}
          <span {...stylex.attrs(styles.label)}>{props.button.label}</span>
        </button>
      }
    >
      <Match when={linkOf(presentation())}>
        {(link) => (
          <a
            href={link().href}
            target="_blank"
            rel="noopener noreferrer"
            title={link().href}
            onClick={(event) => props.ctx.env.handlers.onExternalLink?.(link(), event)}
            {...sx(...look())}
          >
            <span {...stylex.attrs(styles.label)}>{props.button.label}</span>
            <ExternalIcon />
          </a>
        )}
      </Match>
      <Match when={reasonOf(presentation())}>
        {(reason) => (
          <span {...stylex.attrs(styles.disabledCell, !!props.grow && styles.grow)}>
            <button type="button" disabled aria-describedby={reasonId} {...sx(...look(), styles.disabled)}>
              <span {...stylex.attrs(styles.label)}>{props.button.label}</span>
            </button>
            <span id={reasonId} {...stylex.attrs(styles.reason)}>
              {reason()}
            </span>
          </span>
        )}
      </Match>
    </Switch>
  )
}

/** The message's button rows, under the bubble. */
export function ButtonRows(props: { model: ButtonRowsModel; ctx: RowContent }) {
  return (
    <Show when={props.model.rows.length > 0}>
      <div role="group" aria-label="Message actions" {...stylex.attrs(styles.rows)}>
        <For each={props.model.rows} keyed={(row) => row.map((button) => button.key).join("|")}>
          {(row) => (
            <div {...stylex.attrs(styles.row)}>
              <For each={row()} keyed={(button) => button.key}>
                {(button) => <ActionButton button={button()} ctx={props.ctx} grow />}
              </For>
            </div>
          )}
        </For>
      </div>
    </Show>
  )
}

/** A row of card buttons that keep their natural width. */
export function CardButtons(props: { buttons: readonly ButtonModel[]; ctx: RowContent }) {
  return (
    <Show when={props.buttons.length > 0}>
      <div {...stylex.attrs(styles.cardButtons)}>
        <For each={props.buttons} keyed={(button) => button.key}>
          {(button) => <ActionButton button={button()} ctx={props.ctx} />}
        </For>
      </div>
    </Show>
  )
}

const styles = stylex.create({
  rows: { display: "flex", flexDirection: "column", gap: "4px", minInlineSize: 0 },
  row: { display: "flex", gap: "4px", minInlineSize: 0 },
  cardButtons: { display: "flex", flexWrap: "wrap", gap: space.sm },
  grow: { flexGrow: 1, flexBasis: 0, minInlineSize: 0 },
  button: {
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    gap: space.xs,
    minBlockSize: "28px",
    paddingInline: space.lg,
    boxSizing: "border-box",
    borderWidth: "1px",
    borderStyle: "solid",
    borderColor: color.controlBorder,
    borderRadius: radius.control,
    fontFamily: "inherit",
    fontSize: font.sizeBody,
    fontWeight: font.weightMedium,
    lineHeight: "16px",
    textDecoration: "none",
    cursor: { default: "pointer", ":disabled": "default" },
    outline: { default: "none", ":focus-visible": `2px solid ${color.focusRing}` },
    outlineOffset: "1px",
    userSelect: "none",
  },
  label: { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", minInlineSize: 0 },
  disabled: { opacity: 0.5 },
  disabledCell: { display: "inline-flex", flexDirection: "column", alignItems: "stretch", gap: "2px", minInlineSize: 0 },
  reason: { fontSize: font.sizeFootnote, lineHeight: "13px", color: color.secondaryLabel, textAlign: "center" },
})

const toneStyles = stylex.create({
  default: {
    backgroundColor: { default: color.control, ":hover": color.controlHover },
    color: color.controlText,
  },
  primary: {
    backgroundColor: { default: color.accent, ":hover": color.accentHover },
    borderColor: "transparent",
    color: color.onAccent,
  },
  destructive: {
    backgroundColor: { default: color.control, ":hover": color.controlHover },
    color: color.destructive,
  },
})
