/**
 * Bot buttons (Mac `MessageActionRowsView`): rows of equal buttons as wide as
 * the bubble above them, in its gray, and bordered buttons for agent cards. A
 * plain `openUrl` web link is an anchor from the link allowlist; everything
 * else calls `onAction`. A button the viewer cannot use is disabled, and the
 * reason stands once under all the buttons.
 */

import * as stylex from "@stylexjs/stylex"
import { buttonRowHeight, minimalButtonRowHeight, minimalButtonRowsWidth, type ButtonModel, type ButtonRowsModel } from "@inline/chat-ui"
import { Progress, sx } from "@inline/ui/solid"
import { chatText } from "@inline/ui/tokens/chat-text.stylex"
import { color } from "@inline/ui/tokens/color.stylex"
import { font } from "@inline/ui/tokens/font.stylex"
import { radius } from "@inline/ui/tokens/radius.stylex"
import { space } from "@inline/ui/tokens/space.stylex"
import { createMemo, createUniqueId, For, Match, Show, Switch } from "solid-js"
import { type ButtonPresentation, presentButton } from "./buttons"
import { ExternalIcon } from "./icons"
import { minimal } from "../message/minimal.stylex"
import type { RowContent } from "./row-content"

const linkOf = (presentation: ButtonPresentation) => (presentation.kind === "link" ? presentation.link : undefined)
const reasonOf = (presentation: ButtonPresentation) => (presentation.kind === "disabled" ? presentation.reason : undefined)

type Reasons = { readonly all: () => readonly string[]; readonly idOf: (reason: string) => string }

/** Why the viewer cannot use some of the buttons, each reason once. */
function createReasons(buttons: () => readonly ButtonModel[], ctx: () => RowContent): Reasons {
  const id = createUniqueId()
  const all = createMemo(() => [...new Set(buttons().flatMap((button) => reasonOf(presentButton(button, ctx().env.canUse)) ?? []))])
  return { all, idOf: (reason) => `${id}-${all().indexOf(reason)}` }
}

function ReasonLines(props: { reasons: Reasons; style: stylex.StyleXStyles }) {
  return (
    <Show when={props.reasons.all().length > 0}>
      <div {...sx(styles.reasons, props.style)}>
        <For each={props.reasons.all()}>{(reason) => <span id={props.reasons.idOf(reason)}>{reason}</span>}</For>
      </div>
    </Show>
  )
}

/** The label, and under a bubble the second line; the button's tooltip has what is cut off. */
function Label(props: { button: ButtonModel; grow?: boolean }) {
  const subtitle = () => (props.grow ? props.button.subtitle : undefined)
  return (
    <Show when={subtitle()} fallback={<span {...stylex.attrs(styles.label)}>{props.button.label}</span>}>
      {(line) => (
        <span title={`${props.button.label}\n${line()}`} {...stylex.attrs(styles.lines)}>
          <span {...stylex.attrs(styles.label)}>{props.button.label}</span>
          <span {...sx(styles.label, styles.subtitle, props.button.style === "default" && styles.subtitlePlain)}>{line()}</span>
        </span>
      )}
    </Show>
  )
}

function ActionButton(props: { button: ButtonModel; ctx: RowContent; reasons: Reasons; grow?: boolean }) {
  const presentation = createMemo(() => presentButton(props.button, props.ctx.env.canUse))
  const pending = () => props.ctx.runner.isPending(props.button.actionId).get()
  const look = () => [
    styles.button,
    toneStyles[props.button.style],
    props.grow ? styles.underBubble : styles.inCard,
    !!props.grow && props.button.style !== "primary" && styles.underBubblePlain,
    !!props.grow && !!props.ctx.env.layout.minimal && styles.onPage,
  ]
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
          {pending() && <Progress variant="spinner" inherit label="Waiting for the bot" />}
          <Label button={props.button} grow={props.grow} />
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
            <Label button={props.button} grow={props.grow} />
            <ExternalIcon />
          </a>
        )}
      </Match>
      <Match when={reasonOf(presentation())}>
        {(reason) => (
          <button type="button" disabled aria-describedby={props.reasons.idOf(reason())} {...sx(...look(), styles.disabled)}>
            <Label button={props.button} grow={props.grow} />
          </button>
        )}
      </Match>
    </Switch>
  )
}

/** The message's button rows, under the bubble. */
export function ButtonRows(props: { model: ButtonRowsModel; ctx: RowContent }) {
  const reasons = createReasons(() => props.model.rows.flat(), () => props.ctx)
  const height = (row: readonly ButtonModel[]) => `${(props.ctx.env.layout.minimal ? minimalButtonRowHeight : buttonRowHeight)(row)}px`
  return (
    <Show when={props.model.rows.length > 0}>
      <div role="group" aria-label="Message actions" {...sx(styles.rows, !!props.ctx.env.layout.minimal && [styles.rowsOnPage, dynamic.leastWidth(`${minimalButtonRowsWidth(props.model.rows)}px`)])}>
        <For each={props.model.rows} keyed={(row) => row.map((button) => button.key).join("|")}>
          {(row) => (
            <div {...sx(styles.row, dynamic.rowHeight(height(row())))}>
              <For each={row()} keyed={(button) => button.key}>
                {(button) => <ActionButton button={button()} ctx={props.ctx} reasons={reasons} grow />}
              </For>
            </div>
          )}
        </For>
        <ReasonLines reasons={reasons} style={styles.reasonsUnderBubble} />
      </div>
    </Show>
  )
}

/** A card's buttons, of their natural width, for its wrapping footer; the reasons take a line below everything in it. */
export function CardButtons(props: { buttons: readonly ButtonModel[]; ctx: RowContent }) {
  const reasons = createReasons(() => props.buttons, () => props.ctx)
  return (
    <>
      <For each={props.buttons} keyed={(button) => button.key}>
        {(button) => <ActionButton button={button()} ctx={props.ctx} reasons={reasons} />}
      </For>
      <ReasonLines reasons={reasons} style={styles.reasonsInCard} />
    </>
  )
}

const styles = stylex.create({
  // As wide as the bubble, and never less than the Mac's 180.
  rows: { display: "flex", flexDirection: "column", alignSelf: "stretch", gap: "4px", minInlineSize: "min(180px, 100%)" },
  rowsOnPage: { marginBlockStart: minimal.buttonsAbove },
  // Equal parts of the widest label's width, so a label is cut only where the pane ends.
  row: { display: "grid", gridAutoFlow: "column", gridAutoColumns: "minmax(0, 1fr)", gap: "4px" },
  inCard: { minBlockSize: "24px", paddingInline: "11px", fontSize: font.sizeCallout },
  // The label follows the message's text size as far as the button's height lets it.
  underBubble: {
    minInlineSize: 0,
    paddingInline: space.sm,
    borderColor: "transparent",
    borderRadius: "10px",
    fontSize: `clamp(11px, ${chatText.messageFontSize}, 20px)`,
    lineHeight: "24px",
  },
  // Lower in the minimal message style (`minimalButtonRowHeight`).
  onPage: { minBlockSize: 0, lineHeight: "20px" },
  underBubblePlain: { backgroundColor: { default: color.bubbleButton, ":hover": color.bubbleButtonHover } },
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
    lineHeight: "calc(16em / 13)",
    textDecoration: "none",
    cursor: { default: "pointer", ":disabled": "default" },
    outline: { default: "none", ":focus-visible": `2px solid ${color.focusRing}` },
    outlineOffset: "1px",
    userSelect: "none",
  },
  label: { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", minInlineSize: 0 },
  lines: { display: "flex", flexDirection: "column", minInlineSize: 0, textAlign: "center", lineHeight: "calc(18em / 13)" },
  subtitle: {
    fontSize: `clamp(10px, ${chatText.messageFontSize} - 2px, 18px)`,
    fontWeight: font.weightRegular,
    lineHeight: "calc(14em / 11)",
    opacity: 0.75,
  },
  subtitlePlain: { color: color.secondaryLabel, opacity: 1 },
  disabled: { opacity: 0.5 },
  reasons: { display: "flex", flexDirection: "column", fontSize: font.sizeSubheadline, lineHeight: "calc(14em / 11)", color: color.secondaryLabel },
  reasonsUnderBubble: { paddingInline: space.sm },
  reasonsInCard: { order: 1, flexBasis: "100%" },
})

const dynamic = stylex.create({
  rowHeight: (height: string) => ({ gridAutoRows: `minmax(${height}, auto)` }),
  /** Without a bubble they do not go by the words' width alone. */
  leastWidth: (width: string) => ({ minInlineSize: `min(${width}, ${minimal.room})` }),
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
