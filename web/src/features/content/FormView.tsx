/**
 * A form block (Mac `RichBlockFormNodeView`): the field kinds the model
 * defines, straight on the bubble with no frame of its own, and one submit
 * through `onSubmitForm`. The answers live in the
 * session's `FormAnswers`, so they are there when the view comes back. A secret field is a password
 * input that never starts filled and is emptied after the submit, so a
 * submitted secret is never shown back.
 */

import * as stylex from "@stylexjs/stylex"
import {
  type FormAnswer,
  type FormBlock,
  type FormFieldNode,
  type FormOptionNode,
  formButtonLabel,
  formAnswer,
} from "@inline/chat-ui"
import { createDerivedModel } from "@inline/reactive/solid"
import { Button, ChevronDownIcon, Progress, sx } from "@inline/ui/solid"
import { chatText } from "@inline/ui/tokens/chat-text.stylex"
import { color } from "@inline/ui/tokens/color.stylex"
import { font } from "@inline/ui/tokens/font.stylex"
import { motion } from "@inline/ui/tokens/motion.stylex"
import { radius } from "@inline/ui/tokens/radius.stylex"
import { space } from "@inline/ui/tokens/space.stylex"
import { createMemo, createSignal, createUniqueId, For, Match, Show, Switch, untrack } from "solid-js"
import { textDirection } from "./block-layout"
import { formLockReason } from "./form-controller"
import { contentText, RichTextView } from "./RichText"
import type { RowContent } from "./row-content"

export function FormView(props: { block: FormBlock; ctx: RowContent }) {
  const formId = createMemo(() => props.block.formId)
  const closed = createMemo(() => props.block.closed)
  // Per form ID (the row content is fixed for this view): a new node for the
  // same form keeps the answers, until the bot closes it.
  const answers = createDerivedModel(() => {
    formId()
    closed()
    return untrack(() => props.ctx.env.forms.open(props.ctx.rowId, props.block))
  })
  const controller = () => answers().controller
  const session = () => controller().session.get()
  const error = () => controller().error.get()
  const lock = () => formLockReason(props.block, props.ctx.env.canUse)
  const editable = () => {
    // `editable` peeks at the session; read it here so this follows it.
    session()
    return props.ctx.env.handlers.onSubmitForm !== undefined && lock() === undefined && controller().editable(props.block)
  }
  const sending = () => session().phase === "submitting"
  // Sent from here, or on its way: its button is marked as off, not disabled, which would drop keyboard focus.
  const [handedIn, setHandedIn] = createSignal(false)
  const done = () => handedIn() && session().phase !== "editing"
  const statusId = createUniqueId()
  const ctx = () => props.ctx.onCard()
  const set = (fieldId: string, answer: FormAnswer) => controller().setAnswer(props.block, fieldId, answer)

  return (
    <form
      novalidate
      dir={props.block.dir ?? textDirection(props.block.title, ...props.block.fields.map((field) => field.label))}
      aria-describedby={error() || lock() ? statusId : undefined}
      onSubmit={(event) => {
        event.preventDefault()
        if (!editable()) return
        const form = controller()
        const { rowId, env } = props.ctx
        const id = formId()
        void form.submit(props.block, (values) => env.handlers.onSubmitForm!({ rowId, formId: id, values }))
        if (form.session.peek().phase !== "submitting") return
        setHandedIn(true)
        // Sent with Enter in a field: the fields are off now.
        if (event.currentTarget.contains(document.activeElement)) event.submitter?.focus()
      }}
      {...sx(styles.form, ctx().cardOnAccent && [contentText.cardOnAccent, styles.onAccent])}
    >
      <Show when={props.block.title}>
        {(title) => (
          <div {...stylex.attrs(styles.title)}>
            <RichTextView text={title()} ctx={ctx()} />
          </div>
        )}
      </Show>
      <For each={props.block.fields} keyed={(field) => field.key}>
        {(field) => <Field field={field()} answer={formAnswer(props.block, session(), field())} editable={editable()} ctx={ctx()} onAnswer={set} />}
      </For>
      <div {...stylex.attrs(styles.footer)}>
        <Button
          type="submit"
          variant="primary"
          disabled={!editable() && !done()}
          aria-disabled={done() ? "true" : undefined}
          style={done() && styles.off}
        >
          {sending() && <Progress variant="spinner" inherit label="Sending" />}
          {formButtonLabel(props.block, session())}
        </Button>
        <Show when={error() ?? lock()}>
          {(status) => (
            <span
              id={statusId}
              role={error() ? "alert" : undefined}
              {...sx(styles.status, error() !== undefined && styles.error)}
            >
              {status()}
            </span>
          )}
        </Show>
      </div>
    </form>
  )
}

type FormInput = FormFieldNode["input"]
type InputOf<K extends FormInput["kind"]> = Extract<FormInput, { kind: K }>
const inputOf = <K extends FormInput["kind"]>(input: FormInput, kind: K): InputOf<K> | undefined =>
  input.kind === kind ? (input as InputOf<K>) : undefined

type Selection = Extract<FormAnswer, { kind: "selection" }>
const noSelection: Selection = { kind: "selection", optionIds: [] }

function Field(props: {
  field: FormFieldNode
  answer: FormAnswer
  editable: boolean
  ctx: RowContent
  onAnswer: (fieldId: string, answer: FormAnswer) => void
}) {
  const labelId = createUniqueId()
  const descriptionId = createUniqueId()
  const answer = () => props.answer
  const describedBy = () => (props.field.description ? descriptionId : undefined)
  const label = () => (
    <span id={labelId} {...stylex.attrs(styles.label)}>
      <RichTextView text={props.field.label} ctx={props.ctx} />
      {props.field.required && (
        <span aria-hidden="true" {...stylex.attrs(contentText.faint)}>
          *
        </span>
      )}
    </span>
  )
  const description = () => (
    <Show when={props.field.description}>
      {(description) => (
        <span id={descriptionId} {...stylex.attrs(contentText.footer, contentText.secondary, styles.description)}>
          <RichTextView text={description()} ctx={props.ctx} />
        </span>
      )}
    </Show>
  )
  const required = () => (props.field.required ? "true" : undefined)
  const textValue = () => {
    const current = answer()
    return current.kind === "text" ? current.value : ""
  }
  const numberValue = () => {
    const current = answer()
    return current.kind === "number" && current.value !== undefined ? String(current.value) : ""
  }
  const toggleValue = (defaultValue: boolean) => {
    const current = answer()
    return current.kind === "toggle" ? current.value : defaultValue
  }
  const answerText = (event: { currentTarget: { value: string } }) =>
    props.onAnswer(props.field.fieldId, { kind: "text", value: event.currentTarget.value })
  const selection = () => {
    const current = answer()
    return current.kind === "selection" ? current : noSelection
  }

  return (
    <Switch
      fallback={
        <div {...stylex.attrs(styles.field)}>
          <Show when={props.field.header}>
            {(header) => (
              <div {...stylex.attrs(contentText.footer, styles.header)}>
                <RichTextView text={header()} ctx={props.ctx} />
              </div>
            )}
          </Show>
          <div {...stylex.attrs(styles.heading)}>
            {label()}
            {description()}
          </div>
          <Switch>
            <Match when={inputOf(props.field.input, "text")}>
              {(input) => (
                <Show
                  when={input().style === "multiline"}
                  fallback={
                    <input
                      type={input().style === "secret" ? "password" : "text"}
                      autocomplete="off"
                      spellcheck={input().style === "secret" ? false : undefined}
                      dir="auto"
                      aria-labelledby={labelId}
                      aria-describedby={describedBy()}
                      aria-required={required()}
                      disabled={!props.editable}
                      maxlength={input().maxLength}
                      placeholder={input().placeholder}
                      value={textValue()}
                      onInput={answerText}
                      {...stylex.attrs(styles.input)}
                    />
                  }
                >
                  <textarea
                    rows={3}
                    dir="auto"
                    aria-labelledby={labelId}
                    aria-describedby={describedBy()}
                    aria-required={required()}
                    disabled={!props.editable}
                    maxlength={input().maxLength}
                    placeholder={input().placeholder}
                    value={textValue()}
                    onInput={answerText}
                    {...stylex.attrs(styles.input, styles.textarea)}
                  />
                </Show>
              )}
            </Match>
            <Match when={inputOf(props.field.input, "number")}>
              {(input) => (
                <input
                  type="number"
                  inputmode={input().integer ? "numeric" : "decimal"}
                  aria-labelledby={labelId}
                  aria-describedby={describedBy()}
                  aria-required={required()}
                  disabled={!props.editable}
                  min={input().min}
                  max={input().max}
                  step={input().integer ? Math.max(1, Math.round(input().step)) : input().step}
                  value={numberValue()}
                  onInput={(event) => {
                    const raw = event.currentTarget.value
                    const parsed = raw.trim() === "" ? undefined : Number(raw)
                    props.onAnswer(props.field.fieldId, {
                      kind: "number",
                      value: parsed !== undefined && Number.isFinite(parsed) ? parsed : undefined,
                    })
                  }}
                  {...stylex.attrs(styles.input, styles.number)}
                />
              )}
            </Match>
            <Match when={inputOf(props.field.input, "select")}>
              {(input) => (
                <SelectInput
                  input={input()}
                  selection={selection()}
                  labelId={labelId}
                  describedBy={describedBy()}
                  required={required()}
                  disabled={!props.editable}
                  ctx={props.ctx}
                  onChange={(selection) => props.onAnswer(props.field.fieldId, selection)}
                />
              )}
            </Match>
          </Switch>
        </div>
      }
    >
      <Match when={inputOf(props.field.input, "toggle")}>
        {(input) => (
          <label {...stylex.attrs(styles.toggle)}>
            <input
              type="checkbox"
              role="switch"
              aria-describedby={describedBy()}
              disabled={!props.editable}
              checked={toggleValue(input().defaultValue)}
              onChange={(event) => props.onAnswer(props.field.fieldId, { kind: "toggle", value: event.currentTarget.checked })}
              {...stylex.attrs(styles.switch)}
            />
            <span {...stylex.attrs(styles.heading)}>
              {label()}
              {description()}
            </span>
          </label>
        )}
      </Match>
    </Switch>
  )
}

/** The menu's value for "Other"; an option's ID is never empty or starts with a NUL. */
const OTHER = "\0other"

/** One or several of the options (a menu when there are many to pick one from), and "Other" for an answer of one's own. */
function SelectInput(props: {
  input: InputOf<"select">
  selection: Selection
  labelId: string
  describedBy: string | undefined
  required: "true" | undefined
  disabled: boolean
  ctx: RowContent
  onChange: (selection: Selection) => void
}) {
  const name = createUniqueId()
  const menu = () => props.input.presentation === "menu" && !props.input.multiple
  // Kept when another option is picked instead, for whoever comes back to it.
  const [typed, setTyped] = createSignal(untrack(() => props.selection.otherText ?? ""))
  let field: HTMLInputElement | undefined
  const other = () => props.selection.otherText !== undefined
  const setOther = (otherText: string | undefined) =>
    props.onChange({
      kind: "selection",
      // A single choice is either an option or "Other".
      optionIds: props.input.multiple ? props.selection.optionIds : [],
      ...(otherText === undefined ? {} : { otherText }),
    })
  const pickOther = (on: boolean, control: Element) => {
    setOther(on ? typed() : undefined)
    // By pointer, on to the field; from the keyboard the choice may still be on its way to another.
    if (on && !control.matches(":focus-visible")) field?.focus()
  }
  const pick = (optionId: string, on: boolean) => {
    const { optionIds, otherText } = props.selection
    props.onChange(
      props.input.multiple
        ? {
            kind: "selection",
            optionIds: on ? [...optionIds, optionId] : optionIds.filter((id) => id !== optionId),
            ...(otherText === undefined ? {} : { otherText }),
          }
        : { kind: "selection", optionIds: optionId ? [optionId] : [] },
    )
  }
  const answerField = () => (
    <input
      ref={(element) => {
        field = element
      }}
      type="text"
      aria-label="Your answer"
      placeholder="Your answer"
      dir="auto"
      disabled={props.disabled}
      value={typed()}
      onInput={(event) => {
        setTyped(event.currentTarget.value)
        setOther(event.currentTarget.value)
      }}
      {...stylex.attrs(styles.input, styles.answer)}
    />
  )

  return (
    <>
      <Show
        when={menu()}
        fallback={
          <div
            role={props.input.multiple ? "group" : "radiogroup"}
            aria-labelledby={props.labelId}
            aria-describedby={props.describedBy}
            {...stylex.attrs(styles.options)}
          >
            <For each={props.input.options} keyed={(option) => option.key}>
              {(option) => (
                <OptionRow
                  option={option()}
                  name={name}
                  multiple={props.input.multiple}
                  checked={props.selection.optionIds.includes(option().optionId)}
                  disabled={props.disabled}
                  ctx={props.ctx}
                  onChange={(on) => pick(option().optionId, on)}
                />
              )}
            </For>
            <Show when={props.input.allowOther}>
              <div {...stylex.attrs(styles.other)}>
                <label {...stylex.attrs(styles.option)}>
                  <input
                    type={props.input.multiple ? "checkbox" : "radio"}
                    name={name}
                    checked={other()}
                    disabled={props.disabled}
                    onChange={(event) => pickOther(event.currentTarget.checked, event.currentTarget)}
                    {...stylex.attrs(styles.check)}
                  />
                  <span>Other</span>
                </label>
                {answerField()}
              </div>
            </Show>
          </div>
        }
      >
        <span {...stylex.attrs(styles.menuFrame)}>
          <select
            aria-labelledby={props.labelId}
            aria-describedby={props.describedBy}
            aria-required={props.required}
            disabled={props.disabled}
            value={other() ? OTHER : (props.selection.optionIds[0] ?? "")}
            onChange={(event) => {
              const { value } = event.currentTarget
              if (value === OTHER) pickOther(true, event.currentTarget)
              else pick(value, true)
            }}
            {...stylex.attrs(styles.input, styles.menu)}
          >
            <option value="">Choose…</option>
            <For each={props.input.options} keyed={(option) => option.key}>
              {(option) => (
                <option value={option().optionId}>
                  {option().label.document.text}
                  {option().recommended ? " (Recommended)" : ""}
                </option>
              )}
            </For>
            <Show when={props.input.allowOther}>
              <option value={OTHER}>Other</option>
            </Show>
          </select>
          <span aria-hidden="true" {...stylex.attrs(styles.menuArrow)}>
            <ChevronDownIcon size={12} />
          </span>
        </span>
        <Show when={props.input.allowOther}>{answerField()}</Show>
      </Show>
      <OptionPreview options={props.input.options} optionIds={props.selection.optionIds} />
    </>
  )
}

function OptionRow(props: {
  option: FormOptionNode
  name: string
  multiple: boolean
  checked: boolean
  disabled: boolean
  ctx: RowContent
  onChange: (checked: boolean) => void
}) {
  return (
    <label {...stylex.attrs(styles.option)}>
      <input
        type={props.multiple ? "checkbox" : "radio"}
        name={props.name}
        value={props.option.optionId}
        checked={props.checked}
        disabled={props.disabled}
        onChange={(event) => props.onChange(event.currentTarget.checked)}
        {...stylex.attrs(styles.check)}
      />
      <span {...stylex.attrs(styles.optionText)}>
        <span {...stylex.attrs(styles.optionLabel)}>
          <RichTextView text={props.option.label} ctx={props.ctx} />
          {props.option.recommended && <span {...stylex.attrs(styles.recommended)}>Recommended</span>}
        </span>
        <Show when={props.option.description}>
          {(description) => (
            <span {...stylex.attrs(contentText.footer, contentText.secondary)}>
              <RichTextView text={description()} ctx={props.ctx} />
            </span>
          )}
        </Show>
      </span>
    </label>
  )
}

/**
 * What the chosen option comes to, under the choices. Before a choice it is
 * the recommended option's (else the first one's), dimmed. The box is as tall
 * as the longest, so nothing under it moves with the choice.
 */
function OptionPreview(props: { options: readonly FormOptionNode[]; optionIds: readonly string[] }) {
  const options = createMemo(() => props.options.filter((option) => option.preview))
  const chosen = createMemo(() => options().find((option) => props.optionIds.includes(option.optionId)))
  const shown = () => chosen() ?? options().find((option) => option.recommended) ?? options()[0]
  return (
    <Show when={options().length > 0}>
      <div dir="ltr" tabindex={0} role="region" aria-label="Preview" {...stylex.attrs(styles.preview)}>
        <For each={options()} keyed={(option) => option.key}>
          {(option) => (
            <code
              {...sx(
                contentText.mono,
                styles.previewText,
                chosen() === undefined && styles.previewDimmed,
                option().key !== shown()?.key && styles.previewHidden,
              )}
            >
              {option().preview}
            </code>
          )}
        </For>
      </div>
    </Show>
  )
}

const styles = stylex.create({
  off: { opacity: 0.45, pointerEvents: "none" },
  form: { display: "flex", flexDirection: "column", gap: "12px", minInlineSize: 0, margin: 0 },
  onAccent: { padding: "12px", borderRadius: "10px" },
  title: { fontWeight: font.weightSemibold, marginBlockEnd: "-4px" },
  field: { display: "flex", flexDirection: "column", gap: "4px", minInlineSize: 0 },
  heading: { display: "flex", flexDirection: "column", minInlineSize: 0 },
  header: {
    alignSelf: "flex-start",
    paddingBlock: "2px",
    paddingInline: "7px",
    borderRadius: radius.small,
    backgroundColor: "color-mix(in srgb, currentColor 6%, transparent)",
  },
  // Flex: the label's text is a block, which would push the required mark to its own line.
  label: { display: "flex", alignItems: "baseline", columnGap: "3px", fontWeight: font.weightMedium },
  description: { marginBlockStart: "1px" },
  input: {
    minInlineSize: 0,
    inlineSize: "100%",
    maxInlineSize: "360px",
    minBlockSize: "24px",
    paddingBlock: 0,
    paddingInline: "7px",
    boxSizing: "border-box",
    borderWidth: "1px",
    borderStyle: "solid",
    borderColor: color.controlBorder,
    borderRadius: radius.control,
    backgroundColor: color.textBackground,
    color: color.label,
    fontFamily: "inherit",
    // Safari on an iPhone zooms into a field with smaller text than 16.
    fontSize: { default: chatText.messageFontSize, "@media (pointer: coarse)": `max(16px, ${chatText.messageFontSize})` },
    lineHeight: "inherit",
    outline: { default: "none", ":focus-visible": `2px solid ${color.focusRing}` },
    opacity: { default: 1, ":disabled": 0.5 },
    "::placeholder": { color: color.placeholderText },
  },
  textarea: { minBlockSize: "64px", paddingBlock: space.xs, resize: "vertical" },
  number: { inlineSize: "140px", fontVariantNumeric: "tabular-nums" },
  menuFrame: { position: "relative", display: "flex", alignSelf: "flex-start", minInlineSize: 0, maxInlineSize: "100%" },
  menu: {
    appearance: "none",
    inlineSize: "auto",
    maxInlineSize: "100%",
    paddingInlineEnd: "24px",
    textOverflow: "ellipsis",
    backgroundColor: color.control,
    color: color.controlText,
  },
  menuArrow: {
    position: "absolute",
    insetBlock: 0,
    insetInlineEnd: "7px",
    display: "flex",
    alignItems: "center",
    color: color.secondaryLabel,
    pointerEvents: "none",
  },
  options: { display: "flex", flexDirection: "column", gap: { default: "4px", "@media (pointer: coarse)": 0 }, minInlineSize: 0 },
  // The whole line is pressed; a finger needs a taller one.
  option: { display: "flex", alignItems: "flex-start", minInlineSize: 0, paddingBlock: { default: 0, "@media (pointer: coarse)": "10px" }, cursor: "default" },
  // Middle of the first line, with the text 20px in.
  check: {
    fontSize: "inherit",
    lineHeight: "inherit", // the page's own for a control is smaller, and `lh` is measured by it
    flexShrink: 0,
    inlineSize: "13px",
    blockSize: "13px",
    margin: 0,
    marginBlockStart: "calc((1lh - 13px) / 2 + 1px)", // the middle of small letters, not of the line
    marginInlineEnd: "7px",
    accentColor: color.accent,
    outline: { default: "none", ":focus-visible": `2px solid ${color.focusRing}` },
    outlineOffset: "1px",
  },
  optionText: { display: "flex", flexDirection: "column", minInlineSize: 0 },
  optionLabel: { display: "flex", alignItems: "baseline", columnGap: "6px", flexWrap: "wrap" },
  recommended: {
    paddingInline: "4px",
    borderRadius: radius.small,
    borderWidth: "1px",
    borderStyle: "solid",
    borderColor: `color-mix(in srgb, ${color.accent} 45%, transparent)`,
    fontSize: font.sizeFootnote,
    fontWeight: font.weightSemibold,
    lineHeight: "calc(13em / 10)",
    color: color.accent,
  },
  other: { display: "flex", alignItems: "center", gap: "10px", minInlineSize: 0 },
  answer: { flexGrow: 1, flexBasis: 0 },
  // One on top of the other: the box takes the size of the largest.
  preview: {
    display: "grid",
    maxBlockSize: "240px",
    marginBlockStart: "4px",
    padding: "8px",
    boxSizing: "border-box",
    overflow: "auto",
    borderRadius: "6px",
    backgroundColor: "color-mix(in srgb, currentColor 6%, transparent)",
    outline: { default: "none", ":focus-visible": `2px solid ${color.focusRing}` },
  },
  previewText: { gridArea: "1 / 1", whiteSpace: "pre-wrap", overflowWrap: "anywhere", textAlign: "left" },
  previewDimmed: { opacity: 0.55 },
  previewHidden: { visibility: "hidden" },
  toggle: { display: "flex", alignItems: "flex-start", gap: "8px", minInlineSize: 0, paddingBlock: { default: 0, "@media (pointer: coarse)": "8px" }, cursor: "default" },
  // A checkbox drawn as the kit's switch.
  switch: {
    appearance: "none",
    fontSize: "inherit",
    lineHeight: "inherit",
    position: "relative",
    flexShrink: 0,
    inlineSize: "32px",
    blockSize: "18px",
    margin: 0,
    marginBlockStart: "calc((1lh - 18px) / 2)",
    borderRadius: radius.pill,
    backgroundColor: { default: color.controlTrack, ":checked": color.accent },
    transitionProperty: "background-color",
    transitionDuration: motion.durationFast,
    outline: { default: "none", ":focus-visible": `2px solid ${color.focusRing}` },
    outlineOffset: "1px",
    opacity: { default: 1, ":disabled": 0.5 },
    "::before": {
      content: '""',
      position: "absolute",
      insetBlockStart: "2px",
      insetInlineStart: { default: "2px", ":checked": "16px" },
      inlineSize: "14px",
      blockSize: "14px",
      borderRadius: radius.pill,
      backgroundColor: "#ffffff",
      boxShadow: "0 1px 2px rgb(0 0 0 / 0.25)",
      transitionProperty: "inset-inline-start",
      transitionDuration: motion.durationFast,
      transitionTimingFunction: motion.easeStandard,
    },
  },
  footer: { display: "flex", alignItems: "center", flexWrap: "wrap", columnGap: "8px", rowGap: "4px" },
  status: { fontSize: `calc(${chatText.messageFontSize} * 11 / 13)`, color: color.secondaryLabel },
  error: { color: color.destructive },
})
