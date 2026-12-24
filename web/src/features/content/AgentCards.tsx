/**
 * Agent cards (Mac `RichBlockAgentCardNodeViews`, `RichBlockAgentPlan`): plan
 * proposal, approval, review, task suggestion, next step and prompt
 * suggestions. Wording, chips, notes and which buttons show come from the
 * model; buttons call `onAction`, prompts `onCompose`, an opened thread
 * `onOpenPeer`.
 */

import * as stylex from "@stylexjs/stylex"
import { sx } from "@inline/ui/solid"
import {
  type ApprovalBlock,
  documentText,
  type NextStepBlock,
  type PlanProposalBlock,
  type PromptSuggestionsBlock,
  type ReviewBlock,
  type RichBlock,
  type RichText,
  type TaskSuggestionBlock,
} from "@inline/chat-ui"
import type { DecisionState } from "@inline/core-protocol"
import { chatText } from "@inline/ui/tokens/chat-text.stylex"
import { color } from "@inline/ui/tokens/color.stylex"
import { font } from "@inline/ui/tokens/font.stylex"
import { radius } from "@inline/ui/tokens/radius.stylex"
import { space } from "@inline/ui/tokens/space.stylex"
import type { JSX } from "@solidjs/web"
import { children, createSignal, For, Match, Show, Switch } from "solid-js"
import { codeBlockTextClass } from "../message/code-font"
import { RichBlocks } from "./BlockViews"
import { ActionButton, CardButtons } from "./ButtonViews"
import { contentText, RichTextView } from "./RichText"
import type { RowContent } from "./row-content"

type CardBlock = PlanProposalBlock | ApprovalBlock | ReviewBlock | TaskSuggestionBlock | NextStepBlock | PromptSuggestionsBlock

type CardOf<K extends CardBlock["kind"]> = Extract<CardBlock, { kind: K }>
const cardOf = <K extends CardBlock["kind"]>(block: CardBlock, kind: K): CardOf<K> | undefined =>
  block.kind === kind ? (block as CardOf<K>) : undefined

export function AgentCard(props: { block: CardBlock; ctx: RowContent }) {
  return (
    <Switch>
      <Match when={cardOf(props.block, "planProposal")}>{(block) => <PlanCard block={block()} ctx={props.ctx} />}</Match>
      <Match when={cardOf(props.block, "approval")}>{(block) => <ApprovalCard block={block()} ctx={props.ctx} />}</Match>
      <Match when={cardOf(props.block, "review")}>{(block) => <ReviewCard block={block()} ctx={props.ctx} />}</Match>
      <Match when={cardOf(props.block, "taskSuggestion")}>
        {(block) => <TaskSuggestionCard block={block()} ctx={props.ctx} />}
      </Match>
      <Match when={cardOf(props.block, "nextStep")}>{(block) => <NextStepCard block={block()} ctx={props.ctx} />}</Match>
      <Match when={cardOf(props.block, "promptSuggestions")}>{(block) => <PromptChips block={block()} ctx={props.ctx} />}</Match>
    </Switch>
  )
}

function Card(props: {
  kind: string
  dir: "ltr" | "rtl" | undefined
  title: JSX.Element
  chip?: { text: string; tone: ChipTone } | undefined
  children?: JSX.Element
  footer?: JSX.Element
}) {
  return (
    <section data-card={props.kind} dir={props.dir ?? "auto"} {...stylex.attrs(styles.card)}>
      <header {...stylex.attrs(styles.header)}>
        <div {...stylex.attrs(styles.title)}>{props.title}</div>
        <Show when={props.chip}>
          {(chip) => <span {...sx(styles.chip, chipTones[chip().tone])}>{chip().text}</span>}
        </Show>
      </header>
      {props.children}
      {props.footer}
    </section>
  )
}

type ChipTone = "accent" | "positive" | "negative" | "neutral" | "warning"

const decisionTone = (state: DecisionState | undefined): ChipTone => {
  switch (state) {
    case "accepted":
      return "positive"
    case "declined":
      return "negative"
    case "expired":
    case "superseded":
      return "neutral"
    default:
      return "accent"
  }
}

/** Buttons while pending, else the decision note. */
function Decision(props: {
  block: PlanProposalBlock | ApprovalBlock | TaskSuggestionBlock
  ctx: RowContent
  extra?: JSX.Element
}) {
  // Resolved once: it is inspected and drawn.
  const extra = children(() => props.extra)
  return (
    <Switch>
      <Match when={props.block.showButtons && (props.block.buttons.length > 0 || !!extra())}>
        <div {...stylex.attrs(styles.footer)}>
          <CardButtons buttons={props.block.buttons} ctx={props.ctx} />
          {extra()}
        </div>
      </Match>
      <Match when={props.block.note || extra()}>
        <div {...stylex.attrs(styles.footer)}>
          <Show when={props.block.note}>
            {(note) => (
              <div {...stylex.attrs(styles.note)}>
                <Note words={note()} ctx={props.ctx} />
              </div>
            )}
          </Show>
          {extra()}
        </div>
      </Match>
    </Switch>
  )
}

/** What it came to: the bridge's words like any text of the message, the app's own as they are. */
function Note(props: { words: RichText | string; ctx: RowContent }) {
  const text = () => (typeof props.words === "string" ? undefined : props.words)
  return (
    <Show when={text()} fallback={<>{props.words as string}</>}>
      {(shown) => <RichTextView text={shown()} ctx={props.ctx} />}
    </Show>
  )
}

/** The card's title: its text, or the kind's default words. */
function CardTitle(props: { block: { title: PlanProposalBlock["title"]; defaultTitle: string }; ctx: RowContent }) {
  return (
    <Show when={props.block.title} fallback={props.block.defaultTitle}>
      {(title) => <RichTextView text={title()} ctx={props.ctx} />}
    </Show>
  )
}

/** Rough line count of a plan, for "Show full plan": list items count one each. */
const planLines = (blocks: readonly RichBlock[]): number =>
  blocks.reduce((sum, block) => sum + (block.kind === "list" ? block.items.length : block.kind === "separator" ? 0 : 1), 0)

function PlanCard(props: { block: PlanProposalBlock; ctx: RowContent }) {
  const [expanded, setExpanded] = createSignal(false)
  const long = () => planLines(props.block.children) > props.block.collapseAfterLines
  const collapsed = () => long() && !expanded()
  return (
    <Card
      kind="planProposal"
      dir={props.block.dir}
      title={<CardTitle block={props.block} ctx={props.ctx} />}
      chip={props.block.chip ? { text: props.block.chip, tone: decisionTone(props.block.state) } : undefined}
      footer={<Decision block={props.block} ctx={props.ctx} />}
    >
      <div
        {...sx(
          styles.body,
          collapsed() && styles.collapsed,
          collapsed() && dynamic.lines(props.block.collapseAfterLines),
        )}
      >
        <RichBlocks blocks={props.block.children} ctx={props.ctx} />
      </div>
      <Show when={long()}>
        <button
          type="button"
          aria-expanded={expanded() ? "true" : "false"}
          onClick={() => setExpanded(!expanded())}
          {...stylex.attrs(styles.more)}
        >
          {expanded() ? "Show less" : "Show full plan"}
        </button>
      </Show>
    </Card>
  )
}

function ApprovalCard(props: { block: ApprovalBlock; ctx: RowContent }) {
  return (
    <Card
      kind="approval"
      dir={props.block.dir}
      title={<CardTitle block={props.block} ctx={props.ctx} />}
      chip={props.block.chip ? { text: props.block.chip, tone: decisionTone(props.block.state) } : undefined}
      footer={<Decision block={props.block} ctx={props.ctx} />}
    >
      {props.block.command !== undefined && (
        <pre dir="ltr" tabindex={0} {...stylex.attrs(styles.command)}>
          <code class={codeBlockTextClass}>{props.block.command}</code>
        </pre>
      )}
      {props.block.cwd !== undefined && (
        <div dir="ltr" {...stylex.attrs(contentText.mono, contentText.secondary, styles.cwd)}>
          {props.block.cwd}
        </div>
      )}
      <Show when={props.block.reason}>
        {(reason) => (
          <div {...stylex.attrs(contentText.secondary)}>
            <RichTextView text={reason()} ctx={props.ctx} />
          </div>
        )}
      </Show>
      <Show when={props.block.children.length > 0}>
        <div {...stylex.attrs(styles.body)}>
          <RichBlocks blocks={props.block.children} ctx={props.ctx} />
        </div>
      </Show>
    </Card>
  )
}

const verdictTone = (verdict: ReviewBlock["verdict"]): ChipTone =>
  verdict === "correct" ? "positive" : verdict === "incorrect" ? "negative" : verdict === "needsAttention" ? "warning" : "neutral"

const outcomeLabels = { fixed: "Fixed", skipped: "Skipped", noChangeNeeded: "No change needed" } as const

function ReviewCard(props: { block: ReviewBlock; ctx: RowContent }) {
  return (
    <Card
      kind="review"
      dir={props.block.dir}
      title={<CardTitle block={props.block} ctx={props.ctx} />}
      chip={{ text: props.block.chip, tone: verdictTone(props.block.verdict) }}
    >
      <Show when={props.block.summary}>
        {(summary) => (
          <div {...stylex.attrs(styles.body)}>
            <RichTextView text={summary()} ctx={props.ctx} />
          </div>
        )}
      </Show>
      <Show when={props.block.findings.length > 0}>
        <ol {...stylex.attrs(styles.findings)}>
          <For each={props.block.findings} keyed={(finding) => finding.key}>
            {(finding) => (
              <li {...stylex.attrs(styles.finding)}>
                <div {...stylex.attrs(styles.findingHead)}>
                  {finding().priorityLabel && (
                    <span {...sx(styles.priority, priorityTones[finding().priority ?? "p3"])}>
                      {finding().priorityLabel}
                    </span>
                  )}
                  <span {...stylex.attrs(styles.findingTitle)}>
                    <RichTextView text={finding().title} ctx={props.ctx} />
                  </span>
                  <Show when={finding().outcome}>
                    {(outcome) => <span {...stylex.attrs(styles.chip, chipTones.neutral)}>{outcomeLabels[outcome()]}</span>}
                  </Show>
                </div>
                {(finding().path || finding().category || finding().confidence) && (
                  <div {...stylex.attrs(styles.findingMeta, contentText.caption, contentText.secondary)}>
                    {finding().path && (
                      <span dir="ltr" {...stylex.attrs(contentText.mono, contentText.ellipsis)}>
                        {finding().lines ? `${finding().path}:${finding().lines}` : finding().path}
                      </span>
                    )}
                    {finding().category && <span>{finding().category}</span>}
                    {finding().confidence && <span>{finding().confidence === "confirmed" ? "Confirmed" : "Plausible"}</span>}
                  </div>
                )}
                <Show when={finding().body}>
                  {(body) => (
                    <div {...stylex.attrs(contentText.caption)}>
                      <RichTextView text={body()} ctx={props.ctx} />
                    </div>
                  )}
                </Show>
                <Show when={finding().button}>
                  {(button) => (
                    <div>
                      <ActionButton button={button()} ctx={props.ctx} />
                    </div>
                  )}
                </Show>
              </li>
            )}
          </For>
        </ol>
      </Show>
    </Card>
  )
}

function TaskSuggestionCard(props: { block: TaskSuggestionBlock; ctx: RowContent }) {
  return (
    <Card
      kind="taskSuggestion"
      dir={props.block.dir}
      title={<RichTextView text={props.block.title} ctx={props.ctx} />}
      chip={props.block.chip ? { text: props.block.chip, tone: decisionTone(props.block.state) } : undefined}
      footer={
        <Decision
          block={props.block}
          ctx={props.ctx}
          extra={
            props.block.openThread && props.ctx.env.handlers.onOpenPeer ? (
              <button
                type="button"
                onClick={() => {
                  const thread = props.block.openThread
                  if (thread) props.ctx.env.handlers.onOpenPeer?.(thread)
                }}
                {...stylex.attrs(styles.more)}
              >
                Open thread
              </button>
            ) : undefined
          }
        />
      }
    >
      <Show when={props.block.brief}>
        {(brief) => (
          <div {...stylex.attrs(contentText.secondary)}>
            <RichTextView text={brief()} ctx={props.ctx} />
          </div>
        )}
      </Show>
    </Card>
  )
}

function NextStepCard(props: { block: NextStepBlock; ctx: RowContent }) {
  return (
    <Card
      kind="nextStep"
      dir={props.block.dir}
      title={<RichTextView text={props.block.recap} ctx={props.ctx} />}
      chip={props.block.chip ? { text: props.block.chip, tone: "warning" } : undefined}
      footer={
        props.block.buttons.length > 0 ? (
          <div {...stylex.attrs(styles.footer)}>
            <CardButtons buttons={props.block.buttons} ctx={props.ctx} />
          </div>
        ) : undefined
      }
    >
      <Show when={props.block.question}>
        {(question) => (
          <div {...stylex.attrs(styles.question)}>
            <RichTextView text={question()} ctx={props.ctx} />
          </div>
        )}
      </Show>
    </Card>
  )
}

function PromptChips(props: { block: PromptSuggestionsBlock; ctx: RowContent }) {
  return (
    <div role="group" aria-label="Suggested prompts" dir={props.block.dir ?? "auto"} {...stylex.attrs(styles.prompts)}>
      <For each={props.block.prompts} keyed={(prompt) => prompt.key}>
        {(prompt) => (
          <button
            type="button"
            title={prompt().composeText}
            disabled={!props.ctx.env.handlers.onCompose}
            onClick={() => props.ctx.env.handlers.onCompose?.(prompt().composeText)}
            {...stylex.attrs(styles.prompt)}
          >
            {documentText(prompt().label.document)}
          </button>
        )}
      </For>
    </div>
  )
}

/** 12 px at the default text size, wherever it is nested. */
const SMALL_TEXT = `calc(${chatText.messageFontSize} * 12 / 13)`

const styles = stylex.create({
  card: {
    display: "flex",
    flexDirection: "column",
    gap: space.sm,
    minInlineSize: "220px",
    paddingBlock: space.md,
    paddingInline: space.md,
    boxSizing: "border-box",
    borderRadius: radius.content,
    borderWidth: "1px",
    borderStyle: "solid",
    borderColor: color.separator,
    backgroundColor: color.textBackground,
    color: color.label,
  },
  header: { display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: space.md, minInlineSize: 0 },
  title: { fontWeight: font.weightSemibold, minInlineSize: 0, flexGrow: 1 },
  chip: {
    flexShrink: 0,
    paddingInline: space.sm,
    paddingBlock: "1px",
    borderRadius: radius.pill,
    fontSize: font.sizeFootnote,
    fontWeight: font.weightMedium,
    lineHeight: "15px",
    whiteSpace: "nowrap",
  },
  body: { minInlineSize: 0 },
  collapsed: { overflow: "hidden", maskImage: "linear-gradient(to bottom, black 70%, transparent)" },
  more: {
    alignSelf: "flex-start",
    padding: 0,
    borderStyle: "none",
    backgroundColor: "transparent",
    color: color.link,
    fontFamily: "inherit",
    fontSize: SMALL_TEXT,
    cursor: "pointer",
    borderRadius: radius.small,
    outline: { default: "none", ":focus-visible": `2px solid ${color.focusRing}` },
  },
  footer: { display: "flex", alignItems: "center", flexWrap: "wrap", gap: space.md },
  note: { margin: 0, fontSize: SMALL_TEXT, color: color.secondaryLabel },
  command: {
    margin: 0,
    paddingBlock: space.sm,
    paddingInline: space.md,
    overflowX: "auto",
    borderRadius: radius.control,
    backgroundColor: `color-mix(in srgb, ${color.label} 6%, transparent)`,
    fontFamily: font.familyMono,
    fontSize: SMALL_TEXT,
    whiteSpace: "pre",
    textAlign: "left",
    scrollbarWidth: "thin",
    outline: { default: "none", ":focus-visible": `2px solid ${color.focusRing}` },
  },
  cwd: { overflowWrap: "anywhere" },
  findings: { margin: 0, padding: 0, listStyleType: "none", display: "flex", flexDirection: "column", gap: space.md },
  finding: {
    display: "flex",
    flexDirection: "column",
    gap: space.xxs,
    paddingBlockStart: space.sm,
    borderBlockStartWidth: "1px",
    borderBlockStartStyle: "solid",
    borderBlockStartColor: color.separator,
  },
  findingHead: { display: "flex", alignItems: "baseline", gap: space.sm, minInlineSize: 0 },
  findingTitle: { fontWeight: font.weightMedium, flexGrow: 1, minInlineSize: 0 },
  findingMeta: { display: "flex", flexWrap: "wrap", gap: space.md, minInlineSize: 0 },
  priority: {
    flexShrink: 0,
    paddingInline: space.xs,
    borderRadius: radius.small,
    fontSize: font.sizeFootnote,
    fontWeight: font.weightBold,
    color: color.onAccent,
  },
  question: { fontWeight: font.weightMedium },
  prompts: { display: "flex", flexWrap: "wrap", gap: space.sm },
  prompt: {
    maxInlineSize: "100%",
    paddingBlock: space.xs,
    paddingInline: space.lg,
    borderWidth: "1px",
    borderStyle: "solid",
    borderColor: color.controlBorder,
    borderRadius: radius.pill,
    backgroundColor: { default: color.control, ":hover": color.controlHover },
    color: color.controlText,
    fontFamily: "inherit",
    fontSize: SMALL_TEXT,
    textAlign: "start",
    cursor: { default: "pointer", ":disabled": "default" },
    outline: { default: "none", ":focus-visible": `2px solid ${color.focusRing}` },
  },
})

const chipTones = stylex.create({
  accent: { color: color.accent, backgroundColor: `color-mix(in srgb, ${color.accent} 14%, transparent)` },
  positive: { color: color.green, backgroundColor: `color-mix(in srgb, ${color.green} 14%, transparent)` },
  negative: { color: color.red, backgroundColor: `color-mix(in srgb, ${color.red} 12%, transparent)` },
  warning: { color: color.orange, backgroundColor: `color-mix(in srgb, ${color.orange} 14%, transparent)` },
  neutral: { color: color.secondaryLabel, backgroundColor: `color-mix(in srgb, ${color.label} 8%, transparent)` },
})

const priorityTones = stylex.create({
  p0: { backgroundColor: color.red },
  p1: { backgroundColor: color.orange },
  p2: { backgroundColor: color.yellow, color: color.label },
  p3: { backgroundColor: color.gray },
})

const dynamic = stylex.create({
  lines: (lines: number) => ({ maxBlockSize: `calc(${lines} * 1.45em)` }),
})
