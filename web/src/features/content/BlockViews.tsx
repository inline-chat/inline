/**
 * Rich blocks: one small component per kind in the block tree
 * (`@inline/chat-ui` `buildBlockTree`), after the Mac's `RichContent/` views.
 * Blocks are listed by their model keys and each view reads its node, so a
 * streaming update (`updateBlockTree`) updates the one block whose node
 * changed. Text ranges render through `MessageText`; code, math and diffs are
 * literal.
 *
 * Every measure is a share of the text size (what it is at 13px, the
 * default), and fills and lines are shares of the text's own color, so blocks
 * look right at every size and in every bubble. The room between blocks is
 * `block-layout.ts`'s.
 */

import * as stylex from "@stylexjs/stylex"
import type {
  CalloutBlock,
  CodeBlock,
  DiffBlock,
  DisclosureBlock,
  FieldsBlock,
  ListBlock,
  ListItem,
  MeterBlock,
  RichBlock,
  RichBlockKind,
  RichText,
  StepsBlock,
  TableBlock,
  WidgetBlock,
} from "@inline/chat-ui"
import { CodeText } from "@inline/chat-ui/solid"
import type { BlockStatus } from "@inline/core-protocol"
import { createDerivedModel, createModel } from "@inline/reactive/solid"
import { IconButton, keepFocus, Progress, sx } from "@inline/ui/solid"
import { chatText } from "@inline/ui/tokens/chat-text.stylex"
import { color } from "@inline/ui/tokens/color.stylex"
import { font } from "@inline/ui/tokens/font.stylex"
import { layer } from "@inline/ui/tokens/layer.stylex"
import { motion } from "@inline/ui/tokens/motion.stylex"
import { radius } from "@inline/ui/tokens/radius.stylex"
import { space } from "@inline/ui/tokens/space.stylex"
import { themeColor } from "@inline/ui/tokens/theme-color.stylex"
import { Dynamic } from "@solidjs/web"
import { createMemo, For, Match, Show, Switch } from "solid-js"
import { codeBlockTextClass } from "../message/code-font"
import { codeClasses, outgoingCodeClasses } from "../message/code-colors"
import { findMarkClass } from "../message/find-mark"
import { textCards } from "../message/text-classes"
import { AgentCard } from "./AgentCards"
import {
  type BlockGap,
  type BlockPlace,
  blocksDirection,
  claimsWidth,
  gapAbove,
  isTextCard,
  languageName,
  lineCount,
  textDirection,
} from "./block-layout"
import { CodeColors } from "./code-colors"
import { FormView } from "./FormView"
import { activityIcon, calloutIcons, CheckIcon, ChevronIcon, CopyIcon, statusIcons, TaskBox } from "./icons"
import { Album, BlockImage } from "./MediaViews"
import { contentText, faintTone, quietTone, RichTextView } from "./RichText"
import type { RowContent } from "./row-content"
import { tableClip } from "./table-clip"
import { ElapsedTimer, TransientFlag } from "./timers"

/** A list of blocks, by key. `place` says what they are in: the message, a list's item or another block. */
export function RichBlocks(props: { blocks: readonly RichBlock[]; place: BlockPlace; ctx: RowContent }) {
  return (
    <For each={props.blocks} keyed={(block) => block.key}>
      {(block, index) => (
        <BlockView
          block={block()}
          gap={gapAbove(block(), props.blocks[index() - 1], props.place)}
          place={props.place}
          ctx={props.ctx}
        />
      )}
    </For>
  )
}

/** One block. Its view stays while its key does; a new node for the key updates what changed in it. */
export function BlockView(props: { block: RichBlock; gap: BlockGap; place: BlockPlace; ctx: RowContent }) {
  const atRoot = () => props.place === "root"
  return (
    <div
      data-block={props.block.kind}
      data-block-key={props.block.key}
      data-claims-width={claimsWidth(props.block) ? "" : undefined}
      {...sx(
        styles.block,
        gapStyles[props.gap],
        claimsWidth(props.block) && styles.wide,
        atRoot() && isTextCard(props.block) && styles.edgeBelow,
        atRoot() && props.block.kind === "table" && !props.ctx.env.layout.minimal && styles.tableAtRoot,
      )}
    >
      <BlockBody block={props.block} place={props.place} ctx={props.ctx} />
    </div>
  )
}

type BlockOf<K extends RichBlockKind> = Extract<RichBlock, { kind: K }>

/** The block when it is one of `kinds`, for `<Match>`. */
const of = <K extends RichBlockKind>(block: RichBlock, ...kinds: K[]): BlockOf<K> | undefined =>
  (kinds as readonly RichBlockKind[]).includes(block.kind) ? (block as BlockOf<K>) : undefined

function BlockBody(props: { block: RichBlock; place: BlockPlace; ctx: RowContent }) {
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
          <div {...sx(contentText.footer, quietTone(props.ctx))}>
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
      <Match when={of(props.block, "list")}>
        {(block) => <ListView block={block()} nested={props.place === "listItem"} ctx={props.ctx} />}
      </Match>
      <Match when={of(props.block, "image")}>{(block) => <BlockImage image={block().image} ctx={props.ctx} />}</Match>
      <Match when={of(props.block, "album")}>
        {(block) => <Album images={block().images} layout={block().layout} ctx={props.ctx} />}
      </Match>
      <Match when={of(props.block, "disclosure")}>{(block) => <DisclosureView block={block()} ctx={props.ctx} />}</Match>
      <Match when={of(props.block, "quote")}>
        {(block) => (
          <blockquote
            dir={block().dir ?? blocksDirection(block().children)}
            {...sx(
              textCards.quote,
              styles.quoteOfBlocks,
              props.ctx.tone === "outgoing" && [textCards.quoteOutgoing, styles.quoteOfBlocksOutgoing],
            )}
          >
            <RichBlocks blocks={block().children} place="nested" ctx={props.ctx} />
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

// ---------------------------------------------------------------------------
// Code

function CodeView(props: { block: CodeBlock; ctx: RowContent }) {
  const copied = createModel(() => new TransientFlag())
  const lines = createMemo(() => lineCount(props.block.code))
  const colors = createModel(() => new CodeColors())
  const parts = createMemo(() => colors.read(props.block.code, props.block.language))
  const outgoing = () => props.ctx.tone === "outgoing"
  const copy = () =>
    props.ctx.env.handlers.onCopyText && (
      <IconButton
        label={copied.on.get() ? "Copied" : "Copy code"}
        icon={copied.on.get() ? <CheckIcon size={13} /> : <CopyIcon size={13} />}
        size="small"
        style={styles.copy}
        onClick={() => {
          props.ctx.env.handlers.onCopyText?.(props.block.code)
          copied.trigger()
        }}
      />
    )
  return (
    <figure dir="ltr" {...sx(styles.figure, styles.codeFigure, textCards.code, outgoing() && textCards.codeOutgoing)}>
      <Show when={props.block.language}>
        {(language) => (
          <figcaption {...sx(styles.codeHeader, styles.codeHeaderInSight, outgoing() && styles.codeHeaderOutgoing, !!props.ctx.env.layout.minimal && styles.codeHeaderOnPage)}>
            <span {...stylex.attrs(styles.codeLanguage)}>{languageName(language())}</span>
            {copy()}
          </figcaption>
        )}
      </Show>
      <div {...stylex.attrs(styles.codeRow)}>
        <Show when={props.block.language}>
          {/* Beside the scrolling code, so it stays in sight and out of what is selected and copied. */}
          <span aria-hidden="true" {...stylex.attrs(textCards.codeText, styles.lineNumbers, styles.codeUnderHeader)}>
            {Array.from({ length: lines() }, (_, index) => index + 1).join("\n")}
          </span>
        </Show>
        <pre
          tabindex={0}
          {...sx(textCards.codeText, styles.codeBody, props.block.language !== undefined && styles.codeUnderHeader)}
        >
          <code ref={colors.attach} class={codeBlockTextClass}>
            <CodeText
              parts={parts()}
              classNames={outgoing() ? outgoingCodeClasses : codeClasses}
              find={props.block.find}
              findClass={findMarkClass}
            />
          </code>
        </pre>
        <Show when={props.block.language === undefined}>
          <span {...stylex.attrs(styles.copyBeside)}>{copy()}</span>
        </Show>
      </div>
    </figure>
  )
}

// ---------------------------------------------------------------------------
// Lists

/** The characters of a list's longest number, which its texts all start behind. */
const numberDigits = (block: ListBlock): number =>
  Math.max(1, ...block.items.map((item) => (item.marker.kind === "number" ? String(item.marker.value).length : 1)))

function ListView(props: { block: ListBlock; nested: boolean; ctx: RowContent }) {
  const digits = createMemo(() => numberDigits(props.block))
  return (
    // The role: Safari drops a list's when it is drawn without the browser's own markers.
    <Dynamic
      component={props.block.ordered ? "ol" : "ul"}
      role="list"
      dir={props.block.dir}
      {...stylex.attrs(styles.list, props.nested && styles.listNested)}
    >
      <For each={props.block.items} keyed={(item) => item.key}>
        {(item) => (
          // Each item reads in its own direction, with its marker on that side.
          <li data-marker={item().markerText} dir={blocksDirection(item().children) ?? props.block.dir} {...stylex.attrs(styles.listItem)}>
            <ListMark item={item()} digits={digits()} />
            <div {...stylex.attrs(styles.listBody)}>
              <RichBlocks blocks={item().children} place="listItem" ctx={props.ctx} />
            </div>
          </li>
        )}
      </For>
    </Dynamic>
  )
}

function ListMark(props: { item: ListItem; digits: number }) {
  const task = () => (props.item.marker.kind === "task" ? props.item.marker : undefined)
  return (
    <Switch
      fallback={
        <span data-list-mark aria-hidden="true" {...stylex.attrs(styles.marker)}>
          <span {...stylex.attrs(styles.dot)} />
        </span>
      }
    >
      <Match when={props.item.marker.kind === "number"}>
        <span data-list-mark {...sx(styles.markerNumber, dynamic.digits(props.digits))}>{props.item.markerText}</span>
      </Match>
      <Match when={task()}>
        {(task) => (
          <span data-list-mark role="img" aria-label={task().checked ? "Done" : "Not done"} {...stylex.attrs(styles.marker)}>
            <span {...stylex.attrs(styles.taskBox)}>
              <TaskBox checked={task().checked} />
            </span>
          </span>
        )}
      </Match>
    </Switch>
  )
}

// ---------------------------------------------------------------------------
// Disclosure: something to open, or a line of an agent's work

function DisclosureView(props: { block: DisclosureBlock; ctx: RowContent }) {
  const open = () => props.ctx.disclosures.open.get().get(props.block.key) ?? props.block.initiallyOpen
  const direction = () => props.block.dir ?? textDirection(props.block.summary)
  return (
    <Show
      when={props.block.children.length > 0}
      fallback={
        // Nothing to open: a line, not a button.
        <div dir={direction()} data-activity={props.block.activity} {...sx(styles.summary, quietTone(props.ctx))}>
          <SummaryParts block={props.block} open={undefined} ctx={props.ctx} />
        </div>
      }
    >
      <details
        open={open()}
        dir={direction()}
        onToggle={(event) => {
          // The browser also fires toggle for the `open` we set; only a change is the user's.
          if (event.currentTarget.open !== open()) props.ctx.disclosures.set(props.block.key, event.currentTarget.open)
        }}
        {...stylex.attrs(styles.details)}
      >
        <summary data-activity={props.block.activity} {...sx(styles.summary, styles.summaryButton, quietTone(props.ctx))}>
          <SummaryParts block={props.block} open={open()} ctx={props.ctx} />
        </summary>
        <Show when={open()}>
          <div {...stylex.attrs(styles.detailsBody)}>
            <RichBlocks blocks={props.block.children} place="nested" ctx={props.ctx} />
          </div>
        </Show>
      </details>
    </Show>
  )
}

/** What a disclosure's line says. `open`: undefined for one with nothing inside, which has no chevron. */
function SummaryParts(props: { block: DisclosureBlock; open: boolean | undefined; ctx: RowContent }) {
  const icon = createMemo(() => activityIcon(props.block.activity))
  return (
    <>
      <Show when={icon()}>{(icon) => <span {...stylex.attrs(styles.activity)}>{icon()()}</span>}</Show>
      <OneLine text={props.block.summary} style={props.block.shimmer ? styles.shimmer : undefined} ctx={props.ctx} />
      <Show when={props.block.timer}>{(timer) => <Elapsed startedAt={timer().startedAt} ctx={props.ctx} />}</Show>
      <Show when={props.open !== undefined}>
        <span aria-hidden="true" {...sx(styles.chevron, props.open === true && styles.chevronOpen)}>
          <ChevronIcon />
        </span>
      </Show>
      <Show when={props.block.statusBadge}>
        {(status) => (
          <span {...stylex.attrs(styles.summaryStatus)}>
            <StatusBadge status={status()} ctx={props.ctx} />
          </span>
        )}
      </Show>
      <Show when={props.block.timer ? undefined : props.block.meta}>
        {(meta) => <OneLine text={meta()} style={[contentText.footer, faintTone(props.ctx), styles.summaryMeta]} ctx={props.ctx} />}
      </Show>
    </>
  )
}

/** Text held to one line. What is cut shows as a tooltip. */
function OneLine(props: { text: RichText; style: stylex.StyleXStyles; ctx: RowContent }) {
  return (
    <span title={props.text.document.text} {...sx(styles.oneLine, props.style)}>
      <RichTextView text={props.text} ctx={props.ctx} />
    </span>
  )
}

function Elapsed(props: { startedAt: number; ctx: RowContent }) {
  const timer = createDerivedModel(() => new ElapsedTimer(props.startedAt))
  return <Show when={timer().text.get()}>{(text) => <span {...sx(styles.elapsed, faintTone(props.ctx))}>{text()}</span>}</Show>
}

const statusLabels: Record<BlockStatus, string> = {
  pending: "Pending",
  running: "Running",
  waiting: "Waiting",
  done: "Done",
  failed: "Failed",
  cancelled: "Cancelled",
}

/** How far a step or an activity is, as its glyph. */
export function StatusBadge(props: { status: BlockStatus; ctx: RowContent }) {
  const glyph = () => (props.status === "running" ? undefined : statusIcons[props.status])
  return (
    <Show
      when={glyph()}
      fallback={
        <span {...stylex.attrs(styles.spinner)}>
          <Progress variant="spinner" label={statusLabels.running} />
        </span>
      }
    >
      {(glyph) => (
        <span
          role="img"
          aria-label={statusLabels[props.status]}
          title={statusLabels[props.status]}
          {...sx(styles.status, statusTones[props.status] ?? faintTone(props.ctx))}
        >
          {glyph()()}
        </span>
      )}
    </Show>
  )
}

// ---------------------------------------------------------------------------
// Table

function TableView(props: { block: TableBlock; ctx: RowContent }) {
  const copied = createModel(() => new TransientFlag())
  const align = (index: number) => alignStyles[props.block.alignments[index] ?? "start"]
  const hasHeader = () => props.block.header.length > 0
  const direction = () => {
    const cells = [props.block.header, ...props.block.rows].flat()
    return props.block.dir ?? textDirection(...cells.map((cell) => cell.text))
  }
  return (
    <div {...stylex.attrs(styles.tableBox)}>
      <div role="region" aria-label="Table" tabindex={0} dir={direction()} {...stylex.attrs(styles.tableScroller)}>
        <table {...stylex.attrs(styles.table)}>
          <Show when={hasHeader()}>
            <thead>
              <tr>
                <For each={props.block.header} keyed={(cell) => cell.key}>
                  {(cell, index) => (
                    <th scope="col" {...sx(styles.cell, styles.headerCell, index() > 0 && styles.cellBeside, align(index()))}>
                      <RichTextView text={cell().text} ctx={props.ctx} />
                    </th>
                  )}
                </For>
              </tr>
            </thead>
          </Show>
          <tbody>
            <For each={props.block.rows} keyed={(row) => row.map((cell) => cell.key).join("|")}>
              {(row, rowIndex) => (
                <tr>
                  <For each={row()} keyed={(cell) => cell.key}>
                    {(cell, index) => (
                      <td
                        {...sx(
                          styles.cell,
                          (hasHeader() || rowIndex() > 0) && styles.cellBelow,
                          index() > 0 && styles.cellBeside,
                          align(index()),
                        )}
                      >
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
      {props.ctx.env.handlers.onCopyText && (
        <span {...stylex.attrs(styles.tableCopy)}>
          <IconButton
            label={copied.on.get() ? "Copied" : "Copy table"}
            icon={copied.on.get() ? <CheckIcon size={13} /> : <CopyIcon size={13} />}
            size="small"
            style={styles.copy}
            onClick={() => {
              const { text, html } = tableClip(props.block, direction())
              props.ctx.env.handlers.onCopyText?.(text, html)
              copied.trigger()
            }}
          />
        </span>
      )}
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
  const ctx = () => props.ctx.onCard()
  let lines: HTMLPreElement | undefined
  return (
    <figure dir="ltr" {...sx(styles.figure, textCards.code, ctx().cardOnAccent && contentText.cardOnAccent)}>
      <figcaption {...stylex.attrs(styles.codeHeader, styles.diffHeader)}>
        <span title={path()} {...stylex.attrs(styles.diffPath)}>
          {path()}
        </span>
        <span {...stylex.attrs(styles.diffStats)}>
          <span {...stylex.attrs(contentText.secondary)}>{changeLabels[props.block.change]}</span>
          {props.block.additions !== undefined && <span {...stylex.attrs(styles.diffAdd)}>+{props.block.additions}</span>}
          {props.block.deletions !== undefined && <span {...stylex.attrs(styles.diffDelete)}>−{props.block.deletions}</span>}
        </span>
      </figcaption>
      <Show when={props.block.lines.length > 0}>
        <pre ref={(element) => (lines = element)} tabindex={0} {...stylex.attrs(textCards.codeText, styles.codeBody, styles.diffBody)}>
          <For each={props.block.lines} keyed={(line) => line.key}>
            {(line) => (
              <span {...sx(styles.diffLine, diffLineStyles[line().kind])}>
                {line().text.length > 0 ? line().text : " "}
              </span>
            )}
          </For>
        </pre>
      </Show>
      <Show
        when={props.block.hiddenLines > 0}
        fallback={props.block.footer && <div {...stylex.attrs(styles.diffFooter, contentText.secondary)}>{props.block.footer}</div>}
      >
        <button
          type="button"
          onMouseDown={keepFocus}
          onClick={(event) => {
            // The button goes with the press; from the keyboard, focus goes on in the lines.
            if (document.activeElement === event.currentTarget) lines?.focus({ preventScroll: true })
            props.ctx.disclosures.set(props.block.key, true)
          }}
          {...stylex.attrs(styles.diffFooter, styles.diffMore, contentText.secondary)}
        >
          {props.block.footer}
        </button>
      </Show>
    </figure>
  )
}

// ---------------------------------------------------------------------------
// Fields, steps, callout, meter

function FieldsView(props: { block: FieldsBlock; ctx: RowContent }) {
  return (
    <dl dir={props.block.dir ?? textDirection(...props.block.fields.map((field) => field.label))} {...stylex.attrs(styles.fields)}>
      <For each={props.block.fields} keyed={(field) => field.key}>
        {(field) => (
          <div {...stylex.attrs(styles.field)}>
            <dt {...sx(styles.fieldLabel, quietTone(props.ctx))}>
              <RichTextView text={field().label} ctx={props.ctx} />
            </dt>
            <dd {...stylex.attrs(styles.fieldValue)}>
              <Show
                when={field().code === undefined}
                fallback={
                  <code dir="ltr" {...stylex.attrs(contentText.mono)}>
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
  const over = (status: BlockStatus | undefined) => status === "done" || status === "cancelled"
  return (
    <ol
      role="list"
      dir={props.block.dir ?? textDirection(...props.block.steps.map((step) => step.text))}
      {...stylex.attrs(styles.steps, props.block.card && styles.stepsCard)}
    >
      <For each={props.block.steps} keyed={(step) => step.key}>
        {(step) => (
          <li {...stylex.attrs(styles.step)}>
            <span {...stylex.attrs(styles.stepIcon)}>
              <StatusBadge status={step().status ?? "pending"} ctx={props.ctx} />
            </span>
            <div {...stylex.attrs(styles.stepText)}>
              <div {...sx(over(step().status) && quietTone(props.ctx))}>
                <RichTextView text={step().text} ctx={props.ctx} />
              </div>
              <Show when={step().detail}>
                {(detail) => (
                  <div {...sx(contentText.footer, quietTone(props.ctx), styles.stepDetail)}>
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

const calloutLabels: Record<CalloutBlock["tone"], string> = {
  info: "Note",
  success: "Success",
  warning: "Warning",
  error: "Error",
}

function CalloutView(props: { block: CalloutBlock; ctx: RowContent }) {
  const direction = () => props.block.dir ?? textDirection(props.block.title) ?? blocksDirection(props.block.children)
  const ctx = () => props.ctx.onCard()
  return (
    <aside
      role="note"
      dir={direction()}
      {...sx(styles.callout, ctx().cardOnAccent && contentText.cardOnAccent, calloutTones[props.block.tone])}
    >
      <span role="img" aria-label={calloutLabels[props.block.tone]} {...sx(styles.calloutIcon, calloutIconTones[props.block.tone])}>
        {calloutIcons[props.block.tone]()}
      </span>
      <div {...stylex.attrs(styles.calloutBody)}>
        <Show when={props.block.title}>
          {(title) => (
            <div {...sx(styles.calloutTitle, props.block.children.length > 0 && styles.calloutTitleAbove)}>
              <RichTextView text={title()} ctx={ctx()} />
            </div>
          )}
        </Show>
        <RichBlocks blocks={props.block.children} place="nested" ctx={ctx()} />
      </div>
    </aside>
  )
}

function MeterView(props: { block: MeterBlock; ctx: RowContent }) {
  return (
    <div dir={textDirection(props.block.label)} {...stylex.attrs(styles.meter)}>
      <div {...stylex.attrs(styles.meterHead)}>
        <RichTextView text={props.block.label} ctx={props.ctx} />
        <Show when={props.block.meta}>
          {(meta) => (
            <span {...sx(contentText.footer, quietTone(props.ctx), styles.meterMeta)}>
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
        <span
          {...sx(
            styles.meterFill,
            meterTones[props.block.tone],
            // The accent would vanish on an accent bubble.
            props.ctx.tone === "outgoing" && props.block.tone === "normal" && styles.meterOutgoing,
            dynamic.fraction(props.block.fraction),
          )}
        />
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
      <p {...sx(styles.widgetNote, quietTone(props.ctx))}>This widget’s content isn’t shown here yet.</p>
    </div>
  )
}

// ---------------------------------------------------------------------------
// Styles. Numbers over 13 are pixels at the default text size, as the Mac draws them.

const SMALL_TEXT = `calc(${chatText.messageFontSize} * 12 / 13)`
const CARD_INSET = `calc(${chatText.messageFontSize} * 10 / 13)` // a quote's, code's and callout's
const BLOCK_GAP = `calc(${chatText.messageFontSize} * 7 / 13)`

// Shares of the text's color, so they hold on gray, on the accent and in the dark.
const LINE = "color-mix(in srgb, currentColor 14%, transparent)"
const FAINT_LINE = "color-mix(in srgb, currentColor 8%, transparent)"
const FAINT_FILL = "color-mix(in srgb, currentColor 4.5%, transparent)"

/** What the header of code that scrolls past has above it, where the messages fade out. */
const HEADER_ABOVE = "7px"
// The fills of `textCards.code` and, from `--card-fill`, of the card around it, as layers over a color.
const CARD_LAYER = "linear-gradient(var(--card-fill, transparent), var(--card-fill, transparent))"
/** What a message without a bubble has behind it while it is under the pointer or selected. */
const ROW_LAYER = "linear-gradient(var(--row-fill, transparent), var(--row-fill, transparent))"
const CODE_TINT = "color-mix(in srgb, currentColor 6%, transparent)"
const CODE_TINT_OUTGOING = "color-mix(in srgb, currentColor 14%, transparent)"
const CODE_GROUND = `linear-gradient(${CODE_TINT}, ${CODE_TINT}), ${CARD_LAYER}`
const CODE_GROUND_OUTGOING = `linear-gradient(${CODE_TINT_OUTGOING}, ${CODE_TINT_OUTGOING}), ${CARD_LAYER}`

const shimmer = stylex.keyframes({
  "0%": { opacity: 1 },
  "50%": { opacity: 0.45 },
  "100%": { opacity: 1 },
})

const gapStyles = stylex.create({
  none: {},
  edge: { marginBlockStart: `calc(${chatText.messageFontSize} * 5 / 13)` },
  paragraph: { marginBlockStart: `calc(${chatText.messageFontSize} * 11 / 13)` },
  listItem: { marginBlockStart: `calc(${chatText.messageFontSize} * 5 / 13)` },
  block: { marginBlockStart: BLOCK_GAP },
  headingAbove: { marginBlockStart: `calc(${chatText.messageFontSize} * 15 / 13)` },
  headingBelow: { marginBlockStart: `calc(${chatText.messageFontSize} * 8 / 13)` },
})

const styles = stylex.create({
  block: { minInlineSize: 0 },
  // Asks for the widest bubble without holding it, as a width would: narrower where the pane is.
  wide: {
    "::before": { content: '""', display: "block", inlineSize: `calc(${chatText.messageFontSize} * 398 / 13)`, maxInlineSize: "100%" },
  },
  edgeBelow: { marginBlockEnd: { default: 0, ":last-child": `calc(${chatText.messageFontSize} * 5 / 13)` } },
  // A table reaches out to 4px from the bubble's sides.
  tableAtRoot: { marginInline: `calc(${chatText.messageFontSize} * -7 / 13)` },
  heading: { fontWeight: font.weightSemibold },
  math: {
    display: "block",
    fontFamily: font.familyMono,
    fontSize: SMALL_TEXT,
    whiteSpace: "pre-wrap",
    overflowWrap: "anywhere",
  },
  // Padding, not a margin, which would run into the gap above it.
  separator: {
    margin: 0,
    paddingBlock: "4px",
    borderStyle: "none",
    blockSize: "1px",
    backgroundColor: LINE,
    backgroundClip: "content-box",
  },
  figure: { margin: 0, minInlineSize: 0, maxInlineSize: "100%", overflow: "hidden" },
  // For the header of code in it: clipped as the code's own figure is, and with its fill to be drawn again.
  quoteOfBlocks: { overflow: "clip", display: "flow-root", "--card-fill": `color-mix(in srgb, ${themeColor.secondaryBubbleLink} 8%, transparent)` },
  quoteOfBlocksOutgoing: { "--card-fill": "color-mix(in srgb, currentColor 12%, transparent)" },
  // Clipped, not hidden: a box that could scroll would hold its header instead of the list.
  codeFigure: { overflow: "clip", display: "flow-root", isolation: "isolate" },
  codeHeader: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: space.md,
    minBlockSize: "24px",
    boxSizing: "border-box",
    paddingInlineStart: CARD_INSET,
    paddingInlineEnd: space.xxs,
    borderBlockEndWidth: "1px",
    borderBlockEndStyle: "solid",
    borderBlockEndColor: FAINT_LINE,
    fontSize: `calc(${chatText.messageFontSize} * 11 / 13)`,
    lineHeight: 1.2,
  },
  /**
   * Stays under the chat's title while its code scrolls past. The code goes
   * behind it, so it has the ground its figure lies on, in layers: the code's
   * tint, that of a card around it, and the bubble (or, without one, the row
   * and the page). It starts a little above
   * the figure, which clips that at rest: the messages fade out there.
   */
  codeHeaderInSight: {
    position: "sticky",
    zIndex: layer.raised,
    insetBlockStart: 0,
    marginBlockStart: `calc(-1 * ${HEADER_ABOVE})`,
    paddingBlockStart: HEADER_ABOVE,
    minBlockSize: `calc(24px + ${HEADER_ABOVE})`,
    backgroundColor: color.secondaryBubble,
    backgroundImage: CODE_GROUND,
  },
  codeHeaderOnPage: { backgroundColor: color.windowBackground, backgroundImage: `${CODE_GROUND}, ${ROW_LAYER}` },
  codeHeaderOutgoing: {
    backgroundColor: { default: color.bubble, "@media (prefers-contrast: more)": color.selectedContentBackground },
    backgroundImage: CODE_GROUND_OUTGOING,
  },
  codeLanguage: { opacity: 0.5, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" },
  copy: { flexShrink: 0, color: "inherit", opacity: { default: 0.5, ":hover": 1, ":focus-visible": 1 } },
  copyBeside: { flexShrink: 0, margin: "4px" },
  codeRow: { display: "flex", alignItems: "flex-start", minInlineSize: 0 },
  codeBody: {
    flexGrow: 1,
    minInlineSize: 0,
    margin: 0,
    padding: CARD_INSET,
    overflowX: "auto",
    textAlign: "left",
    borderRadius: "8px",
    outline: { default: "none", ":focus-visible": `2px solid ${color.focusRing}` },
    outlineOffset: "-2px",
  },
  codeUnderHeader: { paddingBlockStart: `calc(${chatText.messageFontSize} * 5 / 13)` },
  lineNumbers: {
    flexShrink: 0,
    paddingInlineStart: CARD_INSET,
    paddingInlineEnd: "4px",
    paddingBlockEnd: CARD_INSET,
    textAlign: "right",
    fontVariantNumeric: "tabular-nums",
    opacity: 0.28,
    userSelect: "none",
  },
  list: {
    margin: 0,
    padding: 0,
    listStyleType: "none",
    display: "flex",
    flexDirection: "column",
    gap: `calc(${chatText.messageFontSize} * 5 / 13)`,
  },
  listNested: { marginInlineStart: `calc(${chatText.messageFontSize} * 3 / 13)` },
  listItem: { display: "flex", alignItems: "baseline", minInlineSize: 0 },
  // 7px in, then 16 for the marker: the text starts 23 in.
  marker: { flexShrink: 0, alignSelf: "flex-start", inlineSize: "calc(23em / 13)", userSelect: "none" },
  markerNumber: {
    flexShrink: 0,
    boxSizing: "border-box",
    paddingInlineEnd: "calc(7em / 13)",
    textAlign: "end",
    whiteSpace: "nowrap",
    fontVariantNumeric: "tabular-nums",
    userSelect: "none",
  },
  dot: {
    display: "block",
    inlineSize: "max(3px, 4em / 13)",
    blockSize: "max(3px, 4em / 13)",
    marginInlineStart: "calc(6em / 13)",
    marginBlockStart: "calc((1lh - max(3px, 4em / 13)) / 2 + 0.5px)",
    borderRadius: radius.pill,
    backgroundColor: "currentColor",
    forcedColorAdjust: "none",
  },
  taskBox: {
    display: "flex", // not a line of text, whose baseline the box would stand on
    inlineSize: "calc(10.6em / 13)",
    blockSize: "calc(10.6em / 13)",
    marginInlineStart: "calc(5.9em / 13)",
    marginBlockStart: "calc((1lh - 10.6em / 13) / 2 + 0.7px)",
  },
  listBody: { flexGrow: 1, minInlineSize: 0 },
  details: { minInlineSize: 0 },
  summary: { display: "flex", alignItems: "center", minInlineSize: 0 },
  summaryButton: {
    cursor: "pointer",
    listStyleType: "none",
    borderRadius: radius.small,
    outline: { default: "none", ":focus-visible": `2px solid ${color.focusRing}` },
    outlineOffset: "1px",
    "::-webkit-details-marker": { display: "none" },
  },
  activity: { display: "inline-flex", flexShrink: 0, marginInlineEnd: "5px" },
  chevron: {
    display: "inline-flex",
    flexShrink: 0,
    marginInlineStart: "3px",
    transitionProperty: "transform",
    transitionDuration: motion.durationFast,
    transform: { default: null, ":dir(rtl)": "scaleX(-1)" },
  },
  chevronOpen: { transform: { default: "rotate(90deg)", ":dir(rtl)": "scaleX(-1) rotate(90deg)" } },
  // Breaks anywhere, so the cut is at the end of the line and not after its last whole word.
  oneLine: {
    display: "-webkit-box",
    WebkitBoxOrient: "vertical",
    WebkitLineClamp: 1,
    overflow: "hidden",
    minInlineSize: 0,
    wordBreak: "break-all",
  },
  shimmer: {
    animationName: { default: shimmer, "@media (prefers-reduced-motion: reduce)": "none" },
    animationDuration: "1.6s",
    animationIterationCount: "infinite",
    animationTimingFunction: "ease-in-out",
  },
  elapsed: { flexShrink: 0, marginInlineStart: "5px", fontVariantNumeric: "tabular-nums" },
  summaryStatus: { display: "inline-flex", flexShrink: 0, marginInlineStart: "8px" },
  summaryMeta: { flexShrink: 0, maxInlineSize: "40%", marginInlineStart: "8px" },
  detailsBody: { marginBlockStart: BLOCK_GAP },
  status: { display: "inline-flex", alignItems: "center", flexShrink: 0 },
  // As big as the glyphs beside it.
  spinner: { display: "inline-flex", transform: "scale(0.8)" },
  tableBox: {
    position: "relative",
    "--table-copy": { default: "0", ":hover": "1", ":focus-within": "1" },
    // Unseen, the button is not in the way of what it lies on.
    "--table-copy-events": { default: "none", ":hover": "auto", ":focus-within": "auto" },
  },
  // On the table's top edge, clear of the words in its header. There it can lie on the end of the line
  // above, so on touch too it comes only with a tap on the table, which has the focus then.
  tableCopy: {
    position: "absolute",
    zIndex: layer.raised,
    insetBlockEnd: "calc(100% - 7px)",
    insetInlineEnd: "4px",
    display: "flex",
    borderRadius: radius.small,
    backgroundColor: color.popoverBackground,
    boxShadow: `0 0 0 0.5px ${color.layerBorder}, 0 2px 8px light-dark(rgb(0 0 0 / 0.1), rgb(0 0 0 / 0.4))`,
    color: color.label,
    opacity: "var(--table-copy)",
    pointerEvents: "var(--table-copy-events)",
  },
  tableScroller: {
    overflowX: "auto",
    scrollbarWidth: "thin",
    borderRadius: "7px",
    outline: { default: "none", ":focus-visible": `2px solid ${color.focusRing}` },
  },
  table: { borderCollapse: "separate", borderSpacing: 0, minInlineSize: "100%" },
  // A column is never narrower than its longest word; a table too wide for the bubble scrolls.
  cell: {
    paddingBlock: "7px",
    paddingInline: "10px",
    blockSize: "17px",
    verticalAlign: "top",
    overflowWrap: "break-word",
    borderWidth: 0,
    borderStyle: "solid",
    borderColor: LINE,
  },
  headerCell: { fontWeight: font.weightSemibold, backgroundColor: FAINT_FILL },
  cellBelow: { borderBlockStartWidth: "0.5px" },
  cellBeside: { borderInlineStartWidth: "0.5px" },
  diffHeader: { minBlockSize: "28px", paddingInlineEnd: CARD_INSET },
  diffPath: {
    fontFamily: font.familyMono,
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
    minInlineSize: 0,
  },
  diffStats: { display: "inline-flex", gap: space.sm, flexShrink: 0, fontVariantNumeric: "tabular-nums" },
  diffAdd: { color: color.green },
  diffDelete: { color: color.red },
  diffBody: { paddingBlock: "6px", paddingInline: 0 },
  diffLine: { display: "block", paddingInline: CARD_INSET, minInlineSize: "max-content" },
  diffFooter: {
    paddingBlock: space.xs,
    paddingInline: CARD_INSET,
    borderBlockStartWidth: "1px",
    borderBlockStartStyle: "solid",
    borderBlockStartColor: FAINT_LINE,
    fontSize: `calc(${chatText.messageFontSize} * 11 / 13)`,
  },
  diffMore: {
    display: "block",
    inlineSize: "100%",
    minBlockSize: { default: null, "@media (pointer: coarse)": "40px" },
    margin: 0,
    borderWidth: 0,
    backgroundColor: { default: "transparent", ":hover": color.controlHover, ":active": color.controlPressed },
    fontFamily: "inherit",
    lineHeight: "inherit",
    textAlign: "start",
    cursor: "default",
    outline: { default: "none", ":focus-visible": `2px solid ${color.focusRing}` },
    outlineOffset: "-2px",
  },
  fields: {
    display: "grid",
    gridTemplateColumns: "fit-content(max(60px, min(36%, 180px))) minmax(0, 1fr)",
    columnGap: "12px",
    rowGap: "4px",
    margin: 0,
  },
  field: { display: "contents" },
  fieldLabel: { minInlineSize: 0 },
  fieldValue: { margin: 0, minInlineSize: 0 },
  steps: { margin: 0, padding: 0, listStyleType: "none", display: "flex", flexDirection: "column", gap: "5px" },
  stepsCard: {
    paddingBlock: "9px",
    paddingInline: "12px",
    borderRadius: "10px",
    borderWidth: "1px",
    borderStyle: "solid",
    borderColor: LINE,
    backgroundColor: FAINT_FILL,
  },
  step: { display: "flex", alignItems: "flex-start", gap: "6px" },
  // In the middle of the text's first line.
  stepIcon: {
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
    inlineSize: "16px",
    blockSize: "1lh",
  },
  stepText: { minInlineSize: 0, flexGrow: 1 },
  stepDetail: { marginBlockStart: "1px" },
  callout: {
    display: "flex",
    alignItems: "flex-start",
    gap: "8px",
    paddingBlock: "8px",
    paddingInline: "10px",
    borderRadius: "8px",
    borderWidth: "1px",
    borderStyle: "solid",
  },
  calloutIcon: { display: "inline-flex", alignItems: "center", flexShrink: 0, blockSize: "1lh" },
  calloutBody: { flexGrow: 1, minInlineSize: 0 },
  calloutTitle: { fontWeight: font.weightSemibold },
  calloutTitleAbove: { marginBlockEnd: "4px" },
  meter: { display: "flex", flexDirection: "column", gap: "5px" },
  meterHead: { display: "flex", alignItems: "baseline", justifyContent: "space-between", gap: "8px" },
  meterMeta: { flexShrink: 0, maxInlineSize: "50%" },
  meterTrack: {
    position: "relative",
    blockSize: "6px",
    borderRadius: radius.pill,
    overflow: "hidden",
    backgroundColor: "color-mix(in srgb, currentColor 10%, transparent)",
  },
  meterFill: { position: "absolute", insetBlock: 0, insetInlineStart: 0, borderRadius: radius.pill },
  meterOutgoing: { backgroundColor: "currentColor" },
  widget: {
    display: "flex",
    flexDirection: "column",
    justifyContent: "center",
    gap: space.xs,
    inlineSize: "100%",
    paddingInline: space.lg,
    boxSizing: "border-box",
    borderRadius: "10px",
    borderWidth: "1px",
    borderStyle: "dashed",
    borderColor: LINE,
    backgroundColor: FAINT_FILL,
    overflow: "hidden",
  },
  widgetTitle: { fontWeight: font.weightSemibold },
  widgetNote: { margin: 0, fontSize: SMALL_TEXT },
})

// Sizes and their lines (`ChatTypography.headingPointSize`): bigger than the text for three levels, bold for all.
const headingSizes = stylex.create({
  h1: { fontSize: `calc(${chatText.messageFontSize} * 16.5 / 13)`, lineHeight: `calc(${chatText.messageLineHeight} * 21 / 17)` },
  h2: { fontSize: `calc(${chatText.messageFontSize} * 14.5 / 13)`, lineHeight: `calc(${chatText.messageLineHeight} * 19 / 17)` },
  h3: { fontSize: `calc(${chatText.messageFontSize} * 14 / 13)`, lineHeight: `calc(${chatText.messageLineHeight} * 18 / 17)` },
  h4: {},
  h5: {},
  h6: {},
})

const alignStyles = stylex.create({
  start: { textAlign: "start" },
  left: { textAlign: "left" },
  center: { textAlign: "center" },
  right: { textAlign: "right" },
})

const diffLineStyles = stylex.create({
  hunk: { opacity: 0.6, backgroundColor: `color-mix(in srgb, ${color.blue} 10%, transparent)` },
  add: { backgroundColor: `color-mix(in srgb, ${color.green} 16%, transparent)` },
  delete: { backgroundColor: `color-mix(in srgb, ${color.red} 14%, transparent)` },
  context: {},
})

const statusColors = stylex.create({
  waiting: { color: color.orange },
  done: { color: color.green },
  failed: { color: color.red },
})
/** The others (pending, cancelled) are faint. */
const statusTones: Partial<Record<BlockStatus, stylex.StyleXStyles>> = statusColors

// A layer, so they show on the bubble and on a card's own ground alike.
const TINT_BLUE = `color-mix(in srgb, ${color.blue} 8%, transparent)`
const TINT_GREEN = `color-mix(in srgb, ${color.green} 8%, transparent)`
const TINT_ORANGE = `color-mix(in srgb, ${color.orange} 8%, transparent)`
const TINT_RED = `color-mix(in srgb, ${color.red} 8%, transparent)`

const calloutTones = stylex.create({
  info: {
    borderColor: `color-mix(in srgb, ${color.blue} 22%, transparent)`,
    "--card-fill": TINT_BLUE,
    backgroundImage: `linear-gradient(${TINT_BLUE}, ${TINT_BLUE})`,
  },
  success: {
    borderColor: `color-mix(in srgb, ${color.green} 22%, transparent)`,
    "--card-fill": TINT_GREEN,
    backgroundImage: `linear-gradient(${TINT_GREEN}, ${TINT_GREEN})`,
  },
  warning: {
    borderColor: `color-mix(in srgb, ${color.orange} 22%, transparent)`,
    "--card-fill": TINT_ORANGE,
    backgroundImage: `linear-gradient(${TINT_ORANGE}, ${TINT_ORANGE})`,
  },
  error: {
    borderColor: `color-mix(in srgb, ${color.red} 22%, transparent)`,
    "--card-fill": TINT_RED,
    backgroundImage: `linear-gradient(${TINT_RED}, ${TINT_RED})`,
  },
})

const calloutIconTones = stylex.create({
  info: { color: color.blue },
  success: { color: color.green },
  warning: { color: color.orange },
  error: { color: color.red },
})

const meterTones = stylex.create({
  normal: { backgroundColor: color.accent },
  warning: { backgroundColor: color.orange },
  critical: { backgroundColor: color.red },
})

const dynamic = stylex.create({
  // The inset, the number and its dot, and 7px to the text; never less than a bullet takes.
  digits: (digits: number) => ({ minInlineSize: `max(calc(23em / 13), calc(${digits}ch + 1.36em))` }),
  fraction: (fraction: number) => ({ inlineSize: `${Math.round(fraction * 1000) / 10}%` }),
  height: (height: number) => ({ blockSize: `${height}px` }),
})
