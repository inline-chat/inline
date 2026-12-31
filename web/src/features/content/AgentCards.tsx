/**
 * Agent cards (Mac `RichBlockAgentCardNodeViews`, `RichBlockAgentPlan`): plan
 * proposal, approval, review, task suggestion, next step and prompt
 * suggestions. Wording, chips, notes and which buttons show come from the
 * model; buttons call `onAction`, prompts `onCompose`, an opened thread
 * `onOpenPeer`.
 *
 * A card is a faint fill of the text's color with a thin line around it, so it
 * sits on any bubble.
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
import { type Direction, textDirection } from "./block-layout"
import { RichBlocks } from "./BlockViews"
import { CardButtons } from "./ButtonViews"
import { CardIcon, type CardIconName, statusIcons } from "./icons"
import { contentText, RichTextView } from "./RichText"
import type { RowContent } from "./row-content"

type CardBlock = PlanProposalBlock | ApprovalBlock | ReviewBlock | TaskSuggestionBlock | NextStepBlock | PromptSuggestionsBlock

type CardOf<K extends CardBlock["kind"]> = Extract<CardBlock, { kind: K }>
const cardOf = <K extends CardBlock["kind"]>(block: CardBlock, kind: K): CardOf<K> | undefined =>
  block.kind === kind ? (block as CardOf<K>) : undefined

export function AgentCard(props: { block: CardBlock; ctx: RowContent }) {
  return (
    <Switch>
      <Match when={cardOf(props.block, "planProposal")}>{(block) => <PlanCard block={block()} ctx={props.ctx.onCard()} />}</Match>
      <Match when={cardOf(props.block, "approval")}>{(block) => <ApprovalCard block={block()} ctx={props.ctx.onCard()} />}</Match>
      <Match when={cardOf(props.block, "review")}>{(block) => <ReviewCard block={block()} ctx={props.ctx.onCard()} />}</Match>
      <Match when={cardOf(props.block, "taskSuggestion")}>
        {(block) => <TaskSuggestionCard block={block()} ctx={props.ctx.onCard()} />}
      </Match>
      <Match when={cardOf(props.block, "nextStep")}>{(block) => <NextStepCard block={block()} ctx={props.ctx.onCard()} />}</Match>
      <Match when={cardOf(props.block, "promptSuggestions")}>{(block) => <PromptChips block={block()} ctx={props.ctx} />}</Match>
    </Switch>
  )
}

function Card(props: {
  kind: CardBlock["kind"]
  dir: Direction | undefined
  ctx: RowContent
  icon?: CardIconName
  title?: JSX.Element
  chip?: ChipModel | undefined
  children?: JSX.Element
  footer?: JSX.Element
}) {
  // Resolved once: it is inspected and drawn.
  const title = children(() => props.title)
  return (
    <section
      data-card={props.kind}
      dir={props.dir}
      {...sx(styles.card, props.kind === "nextStep" && styles.cardQuiet, props.ctx.cardOnAccent && contentText.cardOnAccent)}
    >
      <Show when={title()}>
        <header {...stylex.attrs(styles.header)}>
          <Show when={props.icon}>
            {(icon) => (
              <span {...stylex.attrs(styles.icon)}>
                <CardIcon name={icon()} />
              </span>
            )}
          </Show>
          <div {...sx(styles.title, styles.titleInHeader, props.chip !== undefined && styles.titleBesideChip)}>{title()}</div>
          <Show when={props.chip}>{(chip) => <Chip chip={chip()} style={styles.chipAtEnd} />}</Show>
        </header>
      </Show>
      {props.children}
      {props.footer}
    </section>
  )
}

type ChipModel = { readonly text: string; readonly tone: ChipTone }

const Chip = (props: { chip: ChipModel; style: stylex.StyleXStyles }) => (
  <span {...sx(styles.chip, chipTones[props.chip.tone], props.style)}>{props.chip.text}</span>
)

type ChipTone = "accent" | "positive" | "negative" | "neutral" | "warning"

const decisionTone = (state: DecisionState | undefined): ChipTone => {
  switch (state) {
    case "accepted":
      return "positive"
    case "declined":
    case "expired":
    case "superseded":
      return "neutral"
    default:
      return "accent"
  }
}

/** An approval asks for a careful look, and a refusal of one is a refusal, not a change of plan. */
const approvalTone = (state: DecisionState | undefined): ChipTone =>
  state === "declined" ? "negative" : state === undefined || state === "pending" ? "warning" : decisionTone(state)

/** Buttons while pending, else the decision note; `extra` stands after them. */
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
      dir={props.block.dir ?? textDirection(props.block.title)}
      ctx={props.ctx}
      icon="plan"
      title={<CardTitle block={props.block} ctx={props.ctx} />}
      chip={props.block.chip ? { text: props.block.chip, tone: decisionTone(props.block.state) } : undefined}
      footer={
        <Decision
          block={props.block}
          ctx={props.ctx}
          extra={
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
          }
        />
      }
    >
      <div
        {...sx(
          styles.body,
          collapsed() && styles.collapsed,
          collapsed() && dynamic.lines(props.block.collapseAfterLines),
        )}
      >
        <RichBlocks blocks={props.block.children} place="nested" ctx={props.ctx} />
      </div>
    </Card>
  )
}

function ApprovalCard(props: { block: ApprovalBlock; ctx: RowContent }) {
  return (
    <Card
      kind="approval"
      dir={props.block.dir ?? textDirection(props.block.title, props.block.reason)}
      ctx={props.ctx}
      icon={props.block.subject ?? "approval"}
      title={<CardTitle block={props.block} ctx={props.ctx} />}
      chip={props.block.chip ? { text: props.block.chip, tone: approvalTone(props.block.state) } : undefined}
      footer={<Decision block={props.block} ctx={props.ctx} />}
    >
      {props.block.command !== undefined && (
        // All of it in sight: this is what is being approved.
        <pre dir="ltr" {...stylex.attrs(styles.command)}>
          <code class={codeBlockTextClass}>{props.block.command}</code>
        </pre>
      )}
      {props.block.cwd !== undefined && (
        <div dir="ltr" {...stylex.attrs(contentText.footer, contentText.secondary)}>
          {props.block.cwd}
        </div>
      )}
      <Show when={props.block.reason}>
        {(reason) => (
          <div>
            <RichTextView text={reason()} ctx={props.ctx} />
          </div>
        )}
      </Show>
      <Show when={props.block.children.length > 0}>
        <div {...stylex.attrs(styles.body)}>
          <RichBlocks blocks={props.block.children} place="nested" ctx={props.ctx} />
        </div>
      </Show>
    </Card>
  )
}

const verdictTone = (verdict: ReviewBlock["verdict"]): ChipTone =>
  verdict === "correct" ? "positive" : verdict === "incorrect" ? "negative" : verdict === "needsAttention" ? "warning" : "neutral"

const outcomeLabels = { fixed: "Fixed", skipped: "Skipped", noChangeNeeded: "No change needed" } as const
const outcomeIcons = { fixed: statusIcons.done, skipped: statusIcons.skipped, noChangeNeeded: statusIcons.none } as const

const Outcome = (props: { outcome: keyof typeof outcomeLabels }) => (
  <span
    role="img"
    aria-label={outcomeLabels[props.outcome]}
    title={outcomeLabels[props.outcome]}
    {...sx(styles.icon, props.outcome === "fixed" ? styles.outcomeFixed : contentText.faint)}
  >
    {outcomeIcons[props.outcome]()}
  </span>
)

function ReviewCard(props: { block: ReviewBlock; ctx: RowContent }) {
  return (
    <Card
      kind="review"
      dir={props.block.dir ?? textDirection(props.block.title, props.block.summary)}
      ctx={props.ctx}
      icon="review"
      title={<CardTitle block={props.block} ctx={props.ctx} />}
      chip={{ text: props.block.chip, tone: verdictTone(props.block.verdict) }}
    >
      <Show when={props.block.summary}>
        {(summary) => (
          <div>
            <RichTextView text={summary()} ctx={props.ctx} />
          </div>
        )}
      </Show>
      <Show when={props.block.findings.length > 0}>
        <ol role="list" {...stylex.attrs(styles.findings)}>
          <For each={props.block.findings} keyed={(finding) => finding.key}>
            {(finding, index) => (
              <li {...sx(styles.finding, (index() > 0 || props.block.summary !== undefined) && styles.findingBelow)}>
                <Show when={finding().priorityLabel}>
                  {(label) => (
                    <Chip chip={{ text: label(), tone: priorityTones[finding().priority ?? "p3"] }} style={styles.chipBefore} />
                  )}
                </Show>
                <div {...stylex.attrs(styles.findingText)}>
                  <div {...stylex.attrs(styles.title)}>
                    <RichTextView text={finding().title} ctx={props.ctx} />
                  </div>
                  {(finding().path || finding().category || finding().confidence) && (
                    <div {...stylex.attrs(styles.findingMeta, contentText.footer, contentText.secondary)}>
                      {finding().path && (
                        <div dir="ltr" {...stylex.attrs(styles.findingPlace)}>
                          {finding().lines ? `${finding().path}:${finding().lines}` : finding().path}
                        </div>
                      )}
                      {finding().category && <div>{finding().category}</div>}
                      {finding().confidence && <div>{finding().confidence === "confirmed" ? "Confirmed" : "Plausible"}</div>}
                    </div>
                  )}
                  <Show when={finding().body}>
                    {(body) => (
                      <div {...stylex.attrs(contentText.footer, contentText.secondary)}>
                        <RichTextView text={body()} ctx={props.ctx} />
                      </div>
                    )}
                  </Show>
                  <Show when={finding().button}>
                    {(button) => (
                      <div {...stylex.attrs(styles.footer, styles.findingButton)}>
                        <CardButtons buttons={[button()]} ctx={props.ctx} />
                      </div>
                    )}
                  </Show>
                </div>
                <Show when={finding().outcome}>{(outcome) => <Outcome outcome={outcome()} />}</Show>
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
      dir={props.block.dir ?? textDirection(props.block.title)}
      ctx={props.ctx}
      icon="task"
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
          <div>
            <RichTextView text={brief()} ctx={props.ctx} />
          </div>
        )}
      </Show>
    </Card>
  )
}

/** Where the work stands and what the reader is asked. A quiet box: words, a question and the buttons. */
function NextStepCard(props: { block: NextStepBlock; ctx: RowContent }) {
  return (
    <Card
      kind="nextStep"
      dir={props.block.dir ?? textDirection(props.block.recap)}
      ctx={props.ctx}
      footer={
        <Show when={props.block.buttons.length > 0 || !!props.block.chip}>
          <div {...stylex.attrs(styles.footer)}>
            <CardButtons buttons={props.block.buttons} ctx={props.ctx} />
            <Show when={props.block.chip}>
              {(chip) => <Chip chip={{ text: chip(), tone: "warning" }} style={styles.chipOnLastRow} />}
            </Show>
          </div>
        </Show>
      }
    >
      <div>
        <RichTextView text={props.block.recap} ctx={props.ctx} />
      </div>
      <Show when={props.block.question}>
        {(question) => (
          <div {...stylex.attrs(styles.title)}>
            <RichTextView text={question()} ctx={props.ctx} />
          </div>
        )}
      </Show>
    </Card>
  )
}

function PromptChips(props: { block: PromptSuggestionsBlock; ctx: RowContent }) {
  return (
    <div
      role="group"
      aria-label="Suggested prompts"
      dir={props.block.dir ?? textDirection(...props.block.prompts.map((prompt) => prompt.label))}
      {...stylex.attrs(styles.prompts)}
    >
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

// Numbers over 13 are pixels at the default text size (`RichBlockAgentCardMetrics`).
const SMALL_TEXT = `calc(${chatText.messageFontSize} * 12 / 13)`
const LINE = "color-mix(in srgb, currentColor 14%, transparent)"
const FAINT_FILL = "color-mix(in srgb, currentColor 4.5%, transparent)"

const styles = stylex.create({
  card: {
    display: "flex",
    flexDirection: "column",
    gap: "6px",
    minInlineSize: 0,
    paddingBlock: "10px",
    paddingInline: "12px",
    borderRadius: "10px",
    borderWidth: "1px",
    borderStyle: "solid",
    borderColor: LINE,
    // For what is on it and needs its ground (a code block's header).
    "--card-fill": FAINT_FILL,
    backgroundColor: FAINT_FILL,
  },
  cardQuiet: { borderColor: "transparent" },
  // The chip goes to a line of its own in a card too narrow to leave the title room.
  header: { display: "flex", alignItems: "flex-start", flexWrap: "wrap", rowGap: "4px", minInlineSize: 0 },
  // In the middle of the title's first line.
  icon: {
    display: "inline-flex",
    alignItems: "center",
    flexShrink: 0,
    blockSize: chatText.messageLineHeight,
    marginInlineEnd: "7px",
    color: color.secondaryLabel,
  },
  title: { fontWeight: font.weightSemibold, minInlineSize: 0, flexGrow: 1 },
  titleInHeader: { flexBasis: "120px" },
  titleBesideChip: { marginInlineEnd: "8px" },
  chip: {
    flexShrink: 0,
    paddingInline: "7px",
    borderRadius: radius.pill,
    fontSize: font.sizeSubheadline,
    fontWeight: font.weightMedium,
    lineHeight: "18px",
    whiteSpace: "nowrap",
  },
  // In the middle of the title's first line.
  chipAtEnd: { marginBlock: `calc((${chatText.messageLineHeight} - 18px) / 2)`, marginInlineStart: "auto" },
  chipBefore: { marginBlock: `calc((${chatText.messageLineHeight} - 18px) / 2)`, marginInlineEnd: "7px" },
  chipOnLastRow: { marginInlineStart: "auto" },
  body: { minInlineSize: 0 },
  collapsed: { overflow: "hidden", maskImage: "linear-gradient(to bottom, black 70%, transparent)" },
  // Its text starts where the card's does, or a little after a button.
  more: {
    minBlockSize: "24px",
    padding: 0,
    marginInlineStart: { default: 0, ":not(:first-child)": "4px" },
    borderStyle: "none",
    backgroundColor: "transparent",
    color: color.link,
    fontFamily: "inherit",
    fontSize: SMALL_TEXT,
    cursor: "pointer",
    borderRadius: radius.small,
    outline: { default: "none", ":focus-visible": `2px solid ${color.focusRing}` },
    outlineOffset: "2px",
  },
  footer: { display: "flex", alignItems: "center", flexWrap: "wrap", gap: "6px" },
  note: { margin: 0, fontSize: `calc(${chatText.messageFontSize} * 11 / 13)`, color: color.secondaryLabel },
  command: {
    margin: 0,
    padding: "7px",
    borderRadius: "6px",
    backgroundColor: "color-mix(in srgb, currentColor 6%, transparent)",
    fontFamily: font.familyMono,
    fontSize: `calc(${chatText.messageFontSize} * 11.5 / 13)`,
    lineHeight: `calc(${chatText.messageLineHeight} * 15 / 17)`,
    whiteSpace: "pre-wrap",
    overflowWrap: "anywhere",
    textAlign: "left",
  },
  findings: { margin: 0, padding: 0, listStyleType: "none", display: "flex", flexDirection: "column", gap: "8px" },
  finding: { display: "flex", alignItems: "flex-start", minInlineSize: 0 },
  findingBelow: { paddingBlockStart: "8px", borderBlockStartWidth: "1px", borderBlockStartStyle: "solid", borderBlockStartColor: LINE },
  findingText: { display: "flex", flexDirection: "column", gap: "2px", flexGrow: 1, minInlineSize: 0 },
  findingMeta: { display: "flex", flexWrap: "wrap", columnGap: space.md, minInlineSize: 0 },
  findingPlace: { fontFamily: font.familyMono, minInlineSize: 0 },
  findingButton: { marginBlockStart: "4px" },
  outcomeFixed: { color: color.green },
  prompts: { display: "flex", flexWrap: "wrap", gap: "6px" },
  prompt: {
    maxInlineSize: "100%",
    minBlockSize: "26px",
    boxSizing: "border-box",
    paddingBlock: "3px",
    paddingInline: "11px",
    borderWidth: "1px",
    borderStyle: "solid",
    borderColor: LINE,
    borderRadius: "13px",
    backgroundColor: { default: FAINT_FILL, ":hover": "color-mix(in srgb, currentColor 9%, transparent)" },
    color: "inherit",
    fontFamily: "inherit",
    fontSize: SMALL_TEXT,
    textAlign: "start",
    cursor: { default: "pointer", ":disabled": "default" },
    outline: { default: "none", ":focus-visible": `2px solid ${color.focusRing}` },
  },
})

const chipTones = stylex.create({
  accent: { color: color.accent, backgroundColor: `color-mix(in srgb, ${color.accent} 13%, transparent)` },
  positive: { color: color.green, backgroundColor: `color-mix(in srgb, ${color.green} 13%, transparent)` },
  negative: { color: color.red, backgroundColor: `color-mix(in srgb, ${color.red} 13%, transparent)` },
  warning: { color: color.orange, backgroundColor: `color-mix(in srgb, ${color.orange} 13%, transparent)` },
  neutral: { color: color.secondaryLabel, backgroundColor: "color-mix(in srgb, currentColor 13%, transparent)" },
})

const priorityTones = { p0: "negative", p1: "warning", p2: "accent", p3: "neutral" } as const satisfies Record<string, ChipTone>

const dynamic = stylex.create({
  lines: (lines: number) => ({ maxBlockSize: `calc(${lines} * 1lh)` }),
})
