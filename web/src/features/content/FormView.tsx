/**
 * A form block (Mac `RichBlockFormNodeView`): the field kinds the model
 * defines, one submit through `onSubmitForm`. The answers live in a
 * `FormController` for the life of the view. A secret field is a password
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
  type FormSession,
} from "@inline/chat-ui"
import { createDerivedModel } from "@inline/reactive/solid"
import { Button, Progress, sx } from "@inline/ui/solid"
import { chatText } from "@inline/ui/tokens/chat-text.stylex"
import { color } from "@inline/ui/tokens/color.stylex"
import { font } from "@inline/ui/tokens/font.stylex"
import { radius } from "@inline/ui/tokens/radius.stylex"
import { space } from "@inline/ui/tokens/space.stylex"
import { createMemo, createSignal, createUniqueId, For, Match, Show, Switch, untrack } from "solid-js"
import { FormController, formLockReason } from "./form-controller"
import { contentText, RichTextView } from "./RichText"
import type { RowContent } from "./row-content"

export function FormView(props: { block: FormBlock; ctx: RowContent }) {
  const formId = createMemo(() => props.block.formId)
  // One controller per form ID (the row content is fixed for this view): a
  // new node for the same form keeps the answers.
  const controller = createDerivedModel(() => {
    const id = formId()
    return untrack(() => {
      const ctx = props.ctx
      const submit = ctx.env.handlers.onSubmitForm
      return new FormController(props.block, submit ? (values) => submit({ rowId: ctx.rowId, formId: id, values }) : undefined)
    })
  })
  const session = () => controller().session.get()
  const error = () => controller().error.get()
  const lock = () => formLockReason(props.block, props.ctx.env.canUse)
  const editable = () => {
    // `editable` peeks at the session; read it here so this follows it.
    session()
    return lock() === undefined && controller().editable(props.block)
  }
  const sending = () => session().phase === "submitting"
  // Sent from here, or on its way: its button is marked as off, not disabled, which would drop keyboard focus.
  const [handedIn, setHandedIn] = createSignal(false)
  const done = () => handedIn() && session().phase !== "editing"
  const statusId = createUniqueId()
  const set = (fieldId: string, answer: FormAnswer) => controller().setAnswer(props.block, fieldId, answer)

  return (
    <form
      novalidate
      dir={props.block.dir ?? "auto"}
      aria-describedby={error() || lock() ? statusId : undefined}
      onSubmit={(event) => {
        event.preventDefault()
        if (!editable()) return
        const form = controller()
        void form.submit(props.block)
        if (form.session.peek().phase !== "submitting") return
        setHandedIn(true)
        // Sent with Enter in a field: the fields are off now.
        if (event.currentTarget.contains(document.activeElement)) event.submitter?.focus()
      }}
      {...stylex.attrs(styles.form)}
    >
      <Show when={props.block.title}>
        {(title) => (
          <div {...stylex.attrs(styles.title)}>
            <RichTextView text={title()} ctx={props.ctx} />
          </div>
        )}
      </Show>
      <For each={props.block.fields} keyed={(field) => field.key}>
        {(field) => <Field field={field()} session={session()} editable={editable()} ctx={props.ctx} onAnswer={set} />}
      </For>
      <div {...stylex.attrs(styles.footer)}>
        <Button
          type="submit"
          variant="primary"
          size="small"
          disabled={!editable() && !done()}
          aria-disabled={done() ? "true" : undefined}
          style={done() && styles.off}
        >
          {sending() && <Progress variant="spinner" label="Sending" />}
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

const noSelection = { kind: "selection" as const, optionIds: [] as readonly string[], otherText: undefined }

function Field(props: {
  field: FormFieldNode
  session: FormSession
  editable: boolean
  ctx: RowContent
  onAnswer: (fieldId: string, answer: FormAnswer) => void
}) {
  const labelId = createUniqueId()
  const descriptionId = createUniqueId()
  const answer = () => props.session.answers[props.field.fieldId]
  const describedBy = () => (props.field.description ? descriptionId : undefined)
  const label = () => (
    <span id={labelId} {...stylex.attrs(styles.label)}>
      <RichTextView text={props.field.label} ctx={props.ctx} />
      {props.field.required && (
        <span aria-hidden="true" {...stylex.attrs(styles.required)}>
          *
        </span>
      )}
    </span>
  )
  const description = () => (
    <Show when={props.field.description}>
      {(description) => (
        <span id={descriptionId} {...stylex.attrs(contentText.caption, contentText.secondary)}>
          <RichTextView text={description()} ctx={props.ctx} />
        </span>
      )}
    </Show>
  )
  const required = () => (props.field.required ? "true" : undefined)
  const textValue = () => {
    const current = answer()
    return current?.kind === "text" ? current.value : ""
  }
  const numberValue = () => {
    const current = answer()
    return current?.kind === "number" && current.value !== undefined ? String(current.value) : ""
  }
  const toggleValue = (defaultValue: boolean) => {
    const current = answer()
    return current?.kind === "toggle" ? current.value : defaultValue
  }
  const answerText = (event: { currentTarget: { value: string } }) =>
    props.onAnswer(props.field.fieldId, { kind: "text", value: event.currentTarget.value })
  const selection = () => {
    const current = answer()
    return current?.kind === "selection" ? current : noSelection
  }

  const select = (input: () => InputOf<"select">) => (
    <>
      <Show
        when={input().presentation === "menu" && !input().multiple}
        fallback={
          <div
            role={input().multiple ? "group" : "radiogroup"}
            aria-labelledby={labelId}
            aria-describedby={describedBy()}
            {...stylex.attrs(styles.options)}
          >
            <For each={input().options} keyed={(option) => option.key}>
              {(option) => (
                <OptionRow
                  option={option()}
                  name={`${props.field.key}:${labelId}`}
                  multiple={input().multiple}
                  checked={selection().optionIds.includes(option().optionId)}
                  disabled={!props.editable}
                  ctx={props.ctx}
                  onChange={(checked) => {
                    const current = selection()
                    const optionId = option().optionId
                    const ids = input().multiple
                      ? checked
                        ? [...current.optionIds, optionId]
                        : current.optionIds.filter((id) => id !== optionId)
                      : [optionId]
                    props.onAnswer(props.field.fieldId, {
                      kind: "selection",
                      optionIds: ids,
                      ...(input().multiple && current.otherText ? { otherText: current.otherText } : {}),
                    })
                  }}
                />
              )}
            </For>
          </div>
        }
      >
        <select
          aria-labelledby={labelId}
          aria-describedby={describedBy()}
          aria-required={required()}
          disabled={!props.editable}
          value={selection().optionIds[0] ?? ""}
          onChange={(event) =>
            props.onAnswer(props.field.fieldId, {
              kind: "selection",
              optionIds: event.currentTarget.value ? [event.currentTarget.value] : [],
            })
          }
          {...stylex.attrs(styles.input)}
        >
          <option value="">Choose…</option>
          <For each={input().options} keyed={(option) => option.key}>
            {(option) => (
              <option value={option().optionId}>
                {option().label.document.text}
                {option().recommended ? " (Recommended)" : ""}
              </option>
            )}
          </For>
        </select>
      </Show>
      <Show when={input().allowOther}>
        <input
          type="text"
          aria-label="Your answer"
          placeholder="Your answer"
          dir="auto"
          disabled={!props.editable}
          value={selection().otherText ?? ""}
          onInput={(event) => {
            const otherText = event.currentTarget.value
            props.onAnswer(props.field.fieldId, {
              kind: "selection",
              // A single choice is either an option or "Other".
              optionIds: input().multiple || otherText.trim() === "" ? selection().optionIds : [],
              otherText,
            })
          }}
          {...stylex.attrs(styles.input)}
        />
      </Show>
    </>
  )

  return (
    <Switch
      fallback={
        <div {...stylex.attrs(styles.field)}>
          <Show when={props.field.header}>
            {(header) => (
              <div {...stylex.attrs(styles.header)}>
                <RichTextView text={header()} ctx={props.ctx} />
              </div>
            )}
          </Show>
          {label()}
          {description()}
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
            <Match when={inputOf(props.field.input, "select")}>{(input) => select(input)}</Match>
          </Switch>
        </div>
      }
    >
      <Match when={inputOf(props.field.input, "toggle")}>
        {(input) => (
          <label {...stylex.attrs(styles.field, styles.toggleRow)}>
            <input
              type="checkbox"
              role="switch"
              aria-describedby={describedBy()}
              disabled={!props.editable}
              checked={toggleValue(input().defaultValue)}
              onChange={(event) => props.onAnswer(props.field.fieldId, { kind: "toggle", value: event.currentTarget.checked })}
              {...stylex.attrs(styles.check)}
            />
            <span {...stylex.attrs(styles.toggleText)}>
              {label()}
              {description()}
            </span>
          </label>
        )}
      </Match>
    </Switch>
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
    <label {...stylex.attrs(styles.option, props.checked && styles.optionChecked)}>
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
            <span {...stylex.attrs(contentText.caption, contentText.secondary)}>
              <RichTextView text={description()} ctx={props.ctx} />
            </span>
          )}
        </Show>
        {props.option.preview && (
          <code dir="ltr" {...stylex.attrs(contentText.mono, styles.preview)}>
            {props.option.preview}
          </code>
        )}
      </span>
    </label>
  )
}

/** 12 px at the default text size, wherever it is nested. */
const SMALL_TEXT = `calc(${chatText.messageFontSize} * 12 / 13)`

const styles = stylex.create({
  off: { opacity: 0.45, pointerEvents: "none" },
  form: {
    display: "flex",
    flexDirection: "column",
    gap: space.md,
    minInlineSize: 0,
    // 220px wide when there is room, narrower in a narrow bubble: this asks for the width without
    // holding it, as a minimum would. Takes no height (the margin gives back the column's gap).
    "::before": { content: "''", inlineSize: "220px", maxInlineSize: "100%", marginBlockEnd: `calc(-1 * ${space.md})` },
    margin: 0,
    paddingBlock: space.md,
    paddingInline: space.md,
    borderRadius: radius.content,
    borderWidth: "1px",
    borderStyle: "solid",
    borderColor: color.separator,
    backgroundColor: color.textBackground,
    color: color.label,
  },
  title: { fontWeight: font.weightSemibold },
  field: { display: "flex", flexDirection: "column", gap: space.xs, minInlineSize: 0 },
  header: { fontSize: SMALL_TEXT, fontWeight: font.weightSemibold, color: color.secondaryLabel },
  // Flex: the label's text is a block, which would push the required mark to its own line.
  label: { display: "flex", alignItems: "baseline", columnGap: "3px", fontWeight: font.weightMedium },
  required: { color: color.destructive },
  input: {
    minInlineSize: 0,
    minBlockSize: "28px",
    paddingInline: space.md,
    boxSizing: "border-box",
    borderWidth: "1px",
    borderStyle: "solid",
    borderColor: color.controlBorder,
    borderRadius: radius.control,
    backgroundColor: color.control,
    color: color.controlText,
    fontFamily: "inherit",
    fontSize: chatText.messageFontSize,
    outline: { default: "none", ":focus-visible": `2px solid ${color.focusRing}` },
    opacity: { default: 1, ":disabled": 0.6 },
  },
  textarea: { minBlockSize: "56px", paddingBlock: space.xs, resize: "vertical" },
  number: { inlineSize: "120px" },
  options: { display: "flex", flexDirection: "column", gap: space.xxs },
  option: {
    display: "flex",
    alignItems: "flex-start",
    gap: space.sm,
    paddingBlock: space.xs,
    paddingInline: space.sm,
    borderRadius: radius.control,
    cursor: "pointer",
    backgroundColor: { default: "transparent", ":hover": color.controlHover },
  },
  optionChecked: { backgroundColor: `color-mix(in srgb, ${color.accent} 10%, transparent)` },
  check: { margin: 0, marginBlockStart: "2px", accentColor: color.accent, flexShrink: 0 },
  optionText: { display: "flex", flexDirection: "column", gap: "1px", minInlineSize: 0 },
  optionLabel: { display: "flex", alignItems: "baseline", gap: space.sm, flexWrap: "wrap" },
  recommended: {
    paddingInline: space.xs,
    borderRadius: radius.small,
    fontSize: font.sizeFootnote,
    fontWeight: font.weightMedium,
    color: color.accent,
    backgroundColor: `color-mix(in srgb, ${color.accent} 12%, transparent)`,
  },
  preview: { whiteSpace: "pre-wrap", color: color.secondaryLabel },
  toggleRow: { flexDirection: "row", alignItems: "flex-start", gap: space.sm, cursor: "pointer" },
  toggleText: { display: "flex", flexDirection: "column", gap: "1px" },
  footer: { display: "flex", alignItems: "center", flexWrap: "wrap", gap: space.md },
  status: { fontSize: SMALL_TEXT, color: color.secondaryLabel },
  error: { color: color.destructive },
})
