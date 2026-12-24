/**
 * Rich blocks: one small component per kind in the block tree
 * (`@inline/chat-ui` `buildBlockTree`), after the Mac's `RichContent/` views.
 * Blocks are listed by their model keys and each view reads its node, so a
 * streaming update (`updateBlockTree`) updates the one block whose node
 * changed. Text ranges render through `MessageText`; code, math and diffs are
 * literal.
 */

import * as stylex from "@stylexjs/stylex"
import type {
  CalloutBlock,
  CodeBlock,
  DiffBlock,
  DisclosureBlock,
  FieldsBlock,
  ListBlock,
  MeterBlock,
  RichBlock,
  RichBlockKind,
  StepsBlock,
  TableBlock,
  WidgetBlock,
} from "@inline/chat-ui"
import { CodeText } from "@inline/chat-ui/solid"
import type { BlockStatus } from "@inline/core-protocol"
import { createDerivedModel, createModel } from "@inline/reactive/solid"
import { IconButton, sx } from "@inline/ui/solid"
import { chatText } from "@inline/ui/tokens/chat-text.stylex"
import { color } from "@inline/ui/tokens/color.stylex"
import { font } from "@inline/ui/tokens/font.stylex"
import { motion } from "@inline/ui/tokens/motion.stylex"
import { radius } from "@inline/ui/tokens/radius.stylex"
import { space } from "@inline/ui/tokens/space.stylex"
import { Dynamic } from "@solidjs/web"
import { createMemo, For, Match, Show, Switch } from "solid-js"
import { codeBlockTextClass } from "../message/code-font"
import { findMarkClass } from "../message/find-mark"
import { AgentCard } from "./AgentCards"
import { FormView } from "./FormView"
import { CheckIcon, ChevronIcon, CircleIcon, ClockIcon, CopyIcon, StopIcon, WarningIcon } from "./icons"
import { Album, BlockImage } from "./MediaViews"
import { contentText, RichTextView } from "./RichText"
import type { RowContent } from "./row-content"
import { ElapsedTimer, TransientFlag } from "./timers"

/** A list of blocks, by key. */
export function RichBlocks(props: { blocks: readonly RichBlock[]; ctx: RowContent }) {
  return (
    <For each={props.blocks} keyed={(block) => block.key}>
      {(block) => <BlockView block={block()} ctx={props.ctx} />}
    </For>
  )
}

/** One block. Its view stays while its key does; a new node for the key updates what changed in it. */
export function BlockView(props: { block: RichBlock; ctx: RowContent }) {
  // Once per node: the debug hook counts the nodes this view was given.
  const block = createMemo(() => {
    const block = props.block
    props.ctx.env.debug?.onBlockRender?.(props.ctx.rowId, block.key)
    return block
  })
  return (
    <div data-block={block().kind} data-block-key={block().key} {...stylex.attrs(styles.block)}>
      <BlockBody block={block()} ctx={props.ctx} />
    </div>
  )
}

type BlockOf<K extends RichBlockKind> = Extract<RichBlock, { kind: K }>

/** The block when it is one of `kinds`, for `<Match>`. */
const of = <K extends RichBlockKind>(block: RichBlock, ...kinds: K[]): BlockOf<K> | undefined =>
  (kinds as readonly RichBlockKind[]).includes(block.kind) ? (block as BlockOf<K>) : undefined

function BlockBody(props: { block: RichBlock; ctx: RowContent }) {
  return (
    <Switch>
      <Match when={of(props.block, "paragraph", "fallback")}>{(block) => <RichTextView text={block().text} ctx={props.ctx} />}</Match>
      <Match when={of(props.block, "heading")}>
        {(block) => (
          <div role="heading" aria-level={block().level} {...sx(styles.heading, headingSizes[`h${block().level}`])}>
            <RichTextView text={block().text} ctx={props.ctx} />
          </div>
        )}
      </Match>
      <Match when={of(props.block, "footer")}>
        {(block) => (
          <div {...sx(contentText.caption, secondaryTone(props.ctx))}>
            <RichTextView text={block().text} ctx={props.ctx} />
          </div>
        )}
      </Match>
      <Match when={of(props.block, "math")}>
        {(block) => (
          <code dir="ltr" {...stylex.attrs(styles.math)}>
            {block().source}
          </code>
        )}
      </Match>
      <Match when={of(props.block, "code")}>{(block) => <CodeView block={block()} ctx={props.ctx} />}</Match>
      <Match when={of(props.block, "separator")}>
        <hr {...stylex.attrs(styles.separator)} />
      </Match>
      <Match when={of(props.block, "list")}>{(block) => <ListView block={block()} ctx={props.ctx} />}</Match>
      <Match when={of(props.block, "image")}>{(block) => <BlockImage image={block().image} ctx={props.ctx} />}</Match>
      <Match when={of(props.block, "album")}>
        {(block) => <Album images={block().images} layout={block().layout} ctx={props.ctx} />}
      </Match>
      <Match when={of(props.block, "disclosure")}>{(block) => <DisclosureView block={block()} ctx={props.ctx} />}</Match>
      <Match when={of(props.block, "quote")}>
        {(block) => (
          <blockquote
            dir={block().dir ?? "auto"}
            {...stylex.attrs(styles.quote, props.ctx.tone === "outgoing" && styles.quoteOutgoing)}
          >
            <RichBlocks blocks={block().children} ctx={props.ctx} />
          </blockquote>
        )}
      </Match>
      <Match when={of(props.block, "table")}>{(block) => <TableView block={block()} ctx={props.ctx} />}</Match>
      <Match when={of(props.block, "diff")}>{(block) => <DiffView block={block()} ctx={props.ctx} />}</Match>
      <Match when={of(props.block, "fields")}>{(block) => <FieldsView block={block()} ctx={props.ctx} />}</Match>
      <Match when={of(props.block, "steps")}>{(block) => <StepsView block={block()} ctx={props.ctx} />}</Match>
      <Match when={of(props.block, "callout")}>{(block) => <CalloutView block={block()} ctx={props.ctx} />}</Match>
      <Match when={of(props.block, "meter")}>{(block) => <MeterView block={block()} ctx={props.ctx} />}</Match>
      <Match when={of(props.block, "form")}>{(block) => <FormView block={block()} ctx={props.ctx} />}</Match>
      <Match when={of(props.block, "widget")}>{(block) => <WidgetPlaceholder block={block()} ctx={props.ctx} />}</Match>
      <Match
        when={of(props.block, "planProposal", "approval", "review", "taskSuggestion", "nextStep", "promptSuggestions")}
      >
        {(block) => <AgentCard block={block()} ctx={props.ctx} />}
      </Match>
    </Switch>
  )
}

const secondaryTone = (ctx: RowContent) => (ctx.tone === "outgoing" ? contentText.secondaryOutgoing : contentText.secondary)

// ---------------------------------------------------------------------------
// Code

function CodeView(props: { block: CodeBlock; ctx: RowContent }) {
  const copied = createModel(() => new TransientFlag())
  return (
    <figure {...stylex.attrs(styles.code, props.ctx.tone === "outgoing" && styles.codeOutgoing)}>
      <figcaption {...stylex.attrs(styles.codeHeader)}>
        <span {...stylex.attrs(styles.codeLanguage)}>{props.block.language ?? "Code"}</span>
        {props.ctx.env.handlers.onCopyText && (
          <IconButton
            label={copied.on.get() ? "Copied" : "Copy code"}
            icon={copied.on.get() ? <CheckIcon /> : <CopyIcon />}
            size="small"
            onClick={() => {
              props.ctx.env.handlers.onCopyText?.(props.block.code)
              copied.trigger()
            }}
          />
        )}
      </figcaption>
      <pre dir="ltr" tabindex={0} {...stylex.attrs(styles.codeBody)}>
        <code class={codeBlockTextClass}>
          <CodeText text={props.block.code} find={props.block.find} findClass={findMarkClass} />
        </code>
      </pre>
    </figure>
  )
}

// ---------------------------------------------------------------------------
// Lists

function ListView(props: { block: ListBlock; ctx: RowContent }) {
  return (
    <Dynamic component={props.block.ordered ? "ol" : "ul"} dir={props.block.dir ?? "auto"} {...stylex.attrs(styles.list)}>
      <For each={props.block.items} keyed={(item) => item.key}>
        {(item) => (
          <li {...stylex.attrs(styles.listItem)}>
            <span
              aria-hidden={item().marker.kind !== "task" ? "true" : undefined}
              role={item().marker.kind === "task" ? "img" : undefined}
              aria-label={item().marker.kind === "task" ? (taskChecked(item().marker) ? "Done" : "Not done") : undefined}
              {...sx(styles.marker, item().marker.kind === "number" && styles.markerNumber)}
            >
              {item().markerText}
            </span>
            <div {...stylex.attrs(styles.listBody)}>
              <RichBlocks blocks={item().children} ctx={props.ctx} />
            </div>
          </li>
        )}
      </For>
    </Dynamic>
  )
}

const taskChecked = (marker: ListBlock["items"][number]["marker"]): boolean => marker.kind === "task" && marker.checked

// ---------------------------------------------------------------------------
// Disclosure

function DisclosureView(props: { block: DisclosureBlock; ctx: RowContent }) {
  const open = () => props.ctx.disclosures.open.get().get(props.block.key) ?? props.block.initiallyOpen
  return (
    <details
      open={open()}
      dir={props.block.dir ?? "auto"}
      onToggle={(event) => {
        // The browser also fires toggle for the `open` we set; only a change is the user's.
        if (event.currentTarget.open !== open()) props.ctx.disclosures.set(props.block.key, event.currentTarget.open)
      }}
      {...stylex.attrs(styles.details, props.block.style === "progress" && styles.detailsProgress)}
    >
      <summary data-activity={props.block.activity} {...sx(styles.summary, secondaryTone(props.ctx))}>
        <span aria-hidden="true" {...sx(styles.chevron, open() && styles.chevronOpen)}>
          <ChevronIcon />
        </span>
        <span {...stylex.attrs(styles.summaryText, !!props.block.shimmer && styles.shimmer)}>
          <RichTextView text={props.block.summary} ctx={props.ctx} />
        </span>
        <Show when={props.block.statusBadge}>{(status) => <StatusBadge status={status()} />}</Show>
        <Show
          when={props.block.timer}
          fallback={
            <Show when={props.block.meta}>
              {(meta) => (
                <span {...stylex.attrs(styles.summaryMeta)}>
                  <RichTextView text={meta()} ctx={props.ctx} />
                </span>
              )}
            </Show>
          }
        >
          {(timer) => <Elapsed startedAt={timer().startedAt} />}
        </Show>
      </summary>
      <Show when={open()}>
        <div {...stylex.attrs(styles.detailsBody)}>
          <RichBlocks blocks={props.block.children} ctx={props.ctx} />
        </div>
      </Show>
    </details>
  )
}

function Elapsed(props: { startedAt: number }) {
  const timer = createDerivedModel(() => new ElapsedTimer(props.startedAt))
  return (
    <Show when={timer().text.get()}>
      {(text) => <span {...stylex.attrs(styles.summaryMeta, styles.tabular)}>{text()}</span>}
    </Show>
  )
}

const statusLabels: Record<BlockStatus, string> = {
  pending: "Pending",
  running: "Running",
  waiting: "Waiting",
  done: "Done",
  failed: "Failed",
  cancelled: "Cancelled",
}

export function StatusBadge(props: { status: BlockStatus }) {
  return (
    <span
      role="img"
      aria-label={statusLabels[props.status]}
      title={statusLabels[props.status]}
      {...stylex.attrs(styles.status, statusTones[props.status])}
    >
      <Switch fallback={<CircleIcon filled={props.status === "running"} />}>
        <Match when={props.status === "failed"}>
          <WarningIcon />
        </Match>
        <Match when={props.status === "cancelled"}>
          <StopIcon />
        </Match>
        <Match when={props.status === "waiting"}>
          <ClockIcon />
        </Match>
        <Match when={props.status === "done"}>
          <CheckIcon size={12} />
        </Match>
      </Switch>
    </span>
  )
}

// ---------------------------------------------------------------------------
// Table

function TableView(props: { block: TableBlock; ctx: RowContent }) {
  const align = (index: number) => alignStyles[props.block.alignments[index] ?? "start"]
  return (
    <div role="region" aria-label="Table" tabindex={0} {...stylex.attrs(styles.tableScroller)}>
      <table dir={props.block.dir ?? "auto"} {...stylex.attrs(styles.table)}>
        <Show when={props.block.header.length > 0}>
          <thead>
            <tr>
              <For each={props.block.header} keyed={(cell) => cell.key}>
                {(cell, index) => (
                  <th scope="col" {...sx(styles.cell, styles.headerCell, align(index()))}>
                    <RichTextView text={cell().text} ctx={props.ctx} />
                  </th>
                )}
              </For>
            </tr>
          </thead>
        </Show>
        <tbody>
          <For each={props.block.rows} keyed={(row) => row.map((cell) => cell.key).join("|")}>
            {(row) => (
              <tr>
                <For each={row()} keyed={(cell) => cell.key}>
                  {(cell, index) => (
                    <td {...sx(styles.cell, align(index()))}>
                      <RichTextView text={cell().text} ctx={props.ctx} />
                    </td>
                  )}
                </For>
              </tr>
            )}
          </For>
        </tbody>
      </table>
    </div>
  )
}

// ---------------------------------------------------------------------------
// Diff

const changeLabels: Record<DiffBlock["change"], string> = {
  added: "Added",
  modified: "Modified",
  deleted: "Deleted",
  renamed: "Renamed",
}

function DiffView(props: { block: DiffBlock; ctx: RowContent }) {
  const path = () => (props.block.previousPath ? `${props.block.previousPath} → ${props.block.path}` : props.block.path)
  return (
    <figure {...stylex.attrs(styles.code)}>
      <figcaption {...stylex.attrs(styles.codeHeader)}>
        <span dir="ltr" title={path()} {...stylex.attrs(styles.diffPath)}>
          {path()}
        </span>
        <span {...stylex.attrs(styles.diffStats)}>
          <span {...stylex.attrs(styles.diffChange)}>{changeLabels[props.block.change]}</span>
          {props.block.additions !== undefined && <span {...stylex.attrs(styles.diffAdd)}>+{props.block.additions}</span>}
          {props.block.deletions !== undefined && <span {...stylex.attrs(styles.diffDelete)}>−{props.block.deletions}</span>}
        </span>
      </figcaption>
      <Show when={props.block.lines.length > 0}>
        <pre dir="ltr" tabindex={0} {...stylex.attrs(styles.codeBody, styles.diffBody)}>
          <For each={props.block.lines} keyed={(line) => line.key}>
            {(line) => (
              <span {...sx(styles.diffLine, diffLineStyles[line().kind])}>
                {line().text.length > 0 ? line().text : " "}
              </span>
            )}
          </For>
        </pre>
      </Show>
      {props.block.footer && <div {...stylex.attrs(styles.diffFooter)}>{props.block.footer}</div>}
    </figure>
  )
}

// ---------------------------------------------------------------------------
// Fields, steps, callout, meter

function FieldsView(props: { block: FieldsBlock; ctx: RowContent }) {
  return (
    <dl dir={props.block.dir ?? "auto"} {...stylex.attrs(styles.fields)}>
      <For each={props.block.fields} keyed={(field) => field.key}>
        {(field) => (
          <div {...stylex.attrs(styles.field)}>
            <dt {...sx(styles.fieldLabel, secondaryTone(props.ctx))}>
              <RichTextView text={field().label} ctx={props.ctx} />
            </dt>
            <dd {...stylex.attrs(styles.fieldValue)}>
              <Show
                when={field().code === undefined}
                fallback={
                  <code dir="ltr" {...stylex.attrs(contentText.mono, styles.fieldCode)}>
                    {field().code}
                  </code>
                }
              >
                <Show when={field().value}>{(value) => <RichTextView text={value()} ctx={props.ctx} />}</Show>
              </Show>
            </dd>
          </div>
        )}
      </For>
    </dl>
  )
}

function StepsView(props: { block: StepsBlock; ctx: RowContent }) {
  return (
    <ol dir={props.block.dir ?? "auto"} {...stylex.attrs(styles.steps, !!props.block.card && styles.card)}>
      <For each={props.block.steps} keyed={(step) => step.key}>
        {(step) => (
          <li {...stylex.attrs(styles.step)}>
            <span {...stylex.attrs(styles.stepIcon)}>
              <StatusBadge status={step().status ?? "pending"} />
            </span>
            <div {...sx(styles.stepText, step().status === "done" && styles.stepDone)}>
              <RichTextView text={step().text} ctx={props.ctx} />
              <Show when={step().detail}>
                {(detail) => (
                  <div {...sx(contentText.caption, secondaryTone(props.ctx))}>
                    <RichTextView text={detail()} ctx={props.ctx} />
                  </div>
                )}
              </Show>
            </div>
          </li>
        )}
      </For>
    </ol>
  )
}

function CalloutView(props: { block: CalloutBlock; ctx: RowContent }) {
  return (
    <aside role="note" dir={props.block.dir ?? "auto"} {...stylex.attrs(styles.callout, calloutTones[props.block.tone])}>
      <Show when={props.block.title}>
        {(title) => (
          <div {...stylex.attrs(styles.calloutTitle)}>
            <RichTextView text={title()} ctx={props.ctx} />
          </div>
        )}
      </Show>
      <RichBlocks blocks={props.block.children} ctx={props.ctx} />
    </aside>
  )
}

function MeterView(props: { block: MeterBlock; ctx: RowContent }) {
  return (
    <div {...stylex.attrs(styles.meter)}>
      <div {...stylex.attrs(styles.meterHead)}>
        <RichTextView text={props.block.label} ctx={props.ctx} />
        <Show when={props.block.meta}>
          {(meta) => (
            <span {...sx(contentText.caption, secondaryTone(props.ctx))}>
              <RichTextView text={meta()} ctx={props.ctx} />
            </span>
          )}
        </Show>
      </div>
      <div
        role="meter"
        aria-valuemin={0}
        aria-valuemax={props.block.max}
        aria-valuenow={props.block.value}
        aria-label={props.block.label.document.text}
        {...stylex.attrs(styles.meterTrack)}
      >
        <span {...sx(styles.meterFill, meterTones[props.block.tone], dynamic.fraction(props.block.fraction))} />
      </div>
    </div>
  )
}

// ---------------------------------------------------------------------------
// Widget: a placeholder of the reserved size. Never an iframe here.

function WidgetPlaceholder(props: { block: WidgetBlock; ctx: RowContent }) {
  return (
    <div
      role="img"
      aria-label={`${props.block.title.document.text || "Widget"}: not shown here yet`}
      data-widget-id={props.block.widgetId}
      {...sx(styles.widget, dynamic.height(Math.min(props.block.height, props.block.maxInlineHeight)))}
    >
      <div {...stylex.attrs(styles.widgetTitle)}>
        <RichTextView text={props.block.title} ctx={props.ctx} />
      </div>
      <p {...stylex.attrs(styles.widgetNote)}>This widget’s content isn’t shown here yet.</p>
    </div>
  )
}

// ---------------------------------------------------------------------------
// Styles

/** 12 px at the default text size, wherever it is nested. */
const SMALL_TEXT = `calc(${chatText.messageFontSize} * 12 / 13)`

const shimmer = stylex.keyframes({
  "0%": { opacity: 1 },
  "50%": { opacity: 0.45 },
  "100%": { opacity: 1 },
})

const styles = stylex.create({
  block: {
    minInlineSize: 0,
    marginBlockStart: { default: space.md, ":first-child": 0 },
  },
  heading: { fontWeight: font.weightSemibold },
  math: {
    display: "block",
    fontFamily: font.familyMono,
    fontSize: SMALL_TEXT,
    whiteSpace: "pre-wrap",
    overflowWrap: "anywhere",
  },
  separator: {
    marginBlock: space.xs,
    marginInline: 0,
    borderStyle: "none",
    blockSize: "1px",
    backgroundColor: color.separator,
  },
  quote: {
    margin: 0,
    paddingInlineStart: space.md,
    borderInlineStartWidth: "3px",
    borderInlineStartStyle: "solid",
    borderInlineStartColor: color.accent,
  },
  quoteOutgoing: { borderInlineStartColor: `color-mix(in srgb, ${color.onAccent} 70%, transparent)` },
  code: {
    margin: 0,
    minInlineSize: 0,
    maxInlineSize: "100%",
    overflow: "hidden",
    borderRadius: radius.control,
    backgroundColor: `color-mix(in srgb, ${color.label} 6%, transparent)`,
  },
  codeOutgoing: { backgroundColor: `color-mix(in srgb, ${color.onAccent} 15%, transparent)` },
  codeHeader: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: space.md,
    minBlockSize: "24px",
    paddingInlineStart: space.md,
    paddingInlineEnd: space.xxs,
    paddingBlock: space.xxs,
    fontSize: SMALL_TEXT,
    color: color.secondaryLabel,
  },
  codeLanguage: { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" },
  codeBody: {
    margin: 0,
    paddingBlock: space.sm,
    paddingInline: space.md,
    overflowX: "auto",
    fontFamily: font.familyMono,
    fontSize: SMALL_TEXT,
    lineHeight: 1.45,
    whiteSpace: "pre",
    textAlign: "left",
    scrollbarWidth: "thin",
    outline: { default: "none", ":focus-visible": `2px solid ${color.focusRing}` },
    outlineOffset: "-2px",
  },
  list: { margin: 0, padding: 0, listStyleType: "none", display: "flex", flexDirection: "column", gap: space.xxs },
  listItem: { display: "flex", alignItems: "baseline", gap: space.sm, minInlineSize: 0 },
  marker: { flexShrink: 0, minInlineSize: "1em", textAlign: "end", userSelect: "none" },
  markerNumber: { fontVariantNumeric: "tabular-nums" },
  listBody: { flexGrow: 1, minInlineSize: 0 },
  details: { minInlineSize: 0 },
  detailsProgress: {},
  summary: {
    display: "flex",
    alignItems: "center",
    gap: space.xs,
    minInlineSize: 0,
    cursor: "pointer",
    listStyleType: "none",
    fontSize: SMALL_TEXT,
    borderRadius: radius.small,
    outline: { default: "none", ":focus-visible": `2px solid ${color.focusRing}` },
    "::-webkit-details-marker": { display: "none" },
  },
  chevron: {
    display: "inline-flex",
    flexShrink: 0,
    transitionProperty: "transform",
    transitionDuration: motion.durationFast,
    transform: { default: null, ":dir(rtl)": "scaleX(-1)" },
  },
  chevronOpen: { transform: { default: "rotate(90deg)", ":dir(rtl)": "scaleX(-1) rotate(90deg)" } },
  summaryText: { flexGrow: 1, minInlineSize: 0, overflow: "hidden" },
  shimmer: {
    animationName: { default: shimmer, "@media (prefers-reduced-motion: reduce)": "none" },
    animationDuration: "1.6s",
    animationIterationCount: "infinite",
    animationTimingFunction: "ease-in-out",
  },
  summaryMeta: { flexShrink: 0, color: color.secondaryLabel },
  tabular: { fontVariantNumeric: "tabular-nums" },
  detailsBody: {
    marginBlockStart: space.sm,
    paddingInlineStart: space.lg,
    borderInlineStartWidth: "1px",
    borderInlineStartStyle: "solid",
    borderInlineStartColor: color.separator,
  },
  status: { display: "inline-flex", alignItems: "center", flexShrink: 0 },
  tableScroller: {
    maxInlineSize: "100%",
    overflowX: "auto",
    scrollbarWidth: "thin",
    borderRadius: radius.small,
    outline: { default: "none", ":focus-visible": `2px solid ${color.focusRing}` },
  },
  table: { borderCollapse: "collapse", fontSize: SMALL_TEXT, minInlineSize: "100%" },
  cell: {
    paddingBlock: space.xs,
    paddingInline: space.md,
    borderWidth: "1px",
    borderStyle: "solid",
    borderColor: color.separator,
    verticalAlign: "top",
    minInlineSize: "48px",
  },
  headerCell: { fontWeight: font.weightSemibold, backgroundColor: `color-mix(in srgb, ${color.label} 4%, transparent)` },
  diffPath: {
    fontFamily: font.familyMono,
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
    minInlineSize: 0,
    color: color.label,
  },
  diffStats: { display: "inline-flex", gap: space.sm, flexShrink: 0, paddingInlineEnd: space.sm, fontVariantNumeric: "tabular-nums" },
  diffChange: { color: color.secondaryLabel },
  diffAdd: { color: color.green },
  diffDelete: { color: color.red },
  diffBody: { paddingInline: 0 },
  diffLine: { display: "block", paddingInline: space.md, minInlineSize: "max-content" },
  diffFooter: { paddingBlock: space.xs, paddingInline: space.md, fontSize: SMALL_TEXT, color: color.secondaryLabel },
  fields: { display: "grid", gridTemplateColumns: "minmax(min-content, max-content) 1fr", columnGap: space.lg, rowGap: space.xs, margin: 0 },
  field: { display: "contents" },
  fieldLabel: { fontSize: SMALL_TEXT, minInlineSize: 0 },
  fieldValue: { margin: 0, minInlineSize: 0, overflowWrap: "anywhere" },
  fieldCode: { overflowWrap: "anywhere" },
  steps: { margin: 0, padding: 0, listStyleType: "none", display: "flex", flexDirection: "column", gap: space.xs },
  card: {
    paddingBlock: space.md,
    paddingInline: space.md,
    borderRadius: radius.content,
    borderWidth: "1px",
    borderStyle: "solid",
    borderColor: color.separator,
  },
  step: { display: "flex", alignItems: "flex-start", gap: space.sm },
  stepIcon: { display: "inline-flex", paddingBlockStart: "3px" },
  stepText: { minInlineSize: 0, flexGrow: 1 },
  stepDone: { color: color.secondaryLabel },
  callout: {
    display: "flex",
    flexDirection: "column",
    gap: space.xs,
    paddingBlock: space.md,
    paddingInline: space.md,
    borderRadius: radius.control,
    borderInlineStartWidth: "3px",
    borderInlineStartStyle: "solid",
  },
  calloutTitle: { fontWeight: font.weightSemibold },
  meter: { display: "flex", flexDirection: "column", gap: space.xs },
  meterHead: { display: "flex", alignItems: "baseline", justifyContent: "space-between", gap: space.md },
  meterTrack: {
    position: "relative",
    blockSize: "6px",
    borderRadius: radius.pill,
    overflow: "hidden",
    backgroundColor: color.controlTrack,
  },
  meterFill: { position: "absolute", insetBlock: 0, insetInlineStart: 0, borderRadius: radius.pill },
  widget: {
    display: "flex",
    flexDirection: "column",
    justifyContent: "center",
    gap: space.xs,
    inlineSize: "100%",
    minInlineSize: "200px",
    paddingInline: space.lg,
    boxSizing: "border-box",
    borderRadius: radius.content,
    borderWidth: "1px",
    borderStyle: "dashed",
    borderColor: color.separator,
    backgroundColor: `color-mix(in srgb, ${color.label} 3%, transparent)`,
    overflow: "hidden",
  },
  widgetTitle: { fontWeight: font.weightSemibold },
  widgetNote: { margin: 0, fontSize: SMALL_TEXT, color: color.secondaryLabel },
})

const headingSizes = stylex.create({
  h1: { fontSize: `calc(${chatText.messageFontSize} * 17 / 13)` },
  h2: { fontSize: `calc(${chatText.messageFontSize} * 15 / 13)` },
  h3: { fontSize: chatText.messageFontSize },
  h4: { fontSize: chatText.messageFontSize },
  h5: { fontSize: SMALL_TEXT },
  h6: { fontSize: SMALL_TEXT, color: color.secondaryLabel },
})

const alignStyles = stylex.create({
  start: { textAlign: "start" },
  left: { textAlign: "left" },
  center: { textAlign: "center" },
  right: { textAlign: "right" },
})

const diffLineStyles = stylex.create({
  hunk: { color: color.secondaryLabel, backgroundColor: `color-mix(in srgb, ${color.blue} 10%, transparent)` },
  add: { backgroundColor: `color-mix(in srgb, ${color.green} 16%, transparent)` },
  delete: { backgroundColor: `color-mix(in srgb, ${color.red} 14%, transparent)` },
  context: {},
})

const statusTones = stylex.create({
  pending: { color: color.tertiaryLabel },
  running: { color: color.accent },
  waiting: { color: color.orange },
  done: { color: color.green },
  failed: { color: color.red },
  cancelled: { color: color.secondaryLabel },
})

const calloutTones = stylex.create({
  info: { borderInlineStartColor: color.blue, backgroundColor: `color-mix(in srgb, ${color.blue} 9%, transparent)` },
  success: { borderInlineStartColor: color.green, backgroundColor: `color-mix(in srgb, ${color.green} 10%, transparent)` },
  warning: { borderInlineStartColor: color.orange, backgroundColor: `color-mix(in srgb, ${color.orange} 11%, transparent)` },
  error: { borderInlineStartColor: color.red, backgroundColor: `color-mix(in srgb, ${color.red} 10%, transparent)` },
})

const meterTones = stylex.create({
  normal: { backgroundColor: color.accent },
  warning: { backgroundColor: color.orange },
  critical: { backgroundColor: color.red },
})

const dynamic = stylex.create({
  fraction: (fraction: number) => ({ inlineSize: `${Math.round(fraction * 1000) / 10}%` }),
  height: (height: number) => ({ blockSize: `${height}px` }),
})
