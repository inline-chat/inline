/**
 * Thin Solid view over the text render model. Renders semantic elements, text
 * as text nodes, and links only from `safeLink` output. No HTML strings, no
 * effects, no StyleX: styling comes in through `classNames` and the
 * `data-kind` attributes, so this file stays portable and testable in a DOM
 * shim.
 *
 * Paragraph text keeps its line breaks and spaces: style paragraphs with
 * `white-space: pre-wrap` (and code blocks with `pre`).
 *
 * `inline` renders phrasing content only, for places where `div` and `p` are
 * invalid (`summary`, `label`, table cells, buttons): `span` wrappers, line
 * breaks as `<br>`, one `<br>` between blocks, a code block as `code`, a
 * quote as a `span` of its paragraphs, display math as `code`. The default
 * output is unchanged.
 *
 * Find-in-chat matches are in the document: pass it through
 * `highlightTextDocument(document, ranges)` first (apart, so its code can load
 * with find). They draw as `<mark data-kind="find">`, inside links and
 * mentions, across marks and lines, and inside code blocks. Unchanged ranges
 * keep node identity; changing them updates only the paragraphs they touch.
 *
 * Lists are keyed by node key and read each node through an accessor, so a
 * node replaced under the same key (streaming, highlights) updates its
 * element in place, and a node returned as the same object touches nothing.
 */

import type { JSX } from "@solidjs/web"
import { createMemo, For, Match, Show, Switch } from "solid-js"
import { clipFind } from "../blocks/text"
import type { CodePart, CodeTone } from "../code"
import type { AppLink, MailLink, PhoneLink, WebLink } from "../links"
import type {
  BlockNode,
  BotCommandNode,
  FindSpan,
  InlineNode,
  LinkNode,
  Mark,
  MentionTarget,
  ParagraphNode,
  TextDocument,
  TextRun,
  ThreadTarget,
} from "../text/types"

/** The DOM event that activated a mention, thread reference or bot command. */
export type MessageTextEvent = (MouseEvent | KeyboardEvent) & { readonly currentTarget: HTMLElement }

/** A click on a link. */
export type MessageTextLinkEvent = MouseEvent & { readonly currentTarget: HTMLAnchorElement }

export type MessageTextHandlers = {
  /** A mention was activated. Without it, mentions render as styled text. */
  readonly onMention?: (target: MentionTarget, event: MessageTextEvent) => void
  /** A thread reference was activated. */
  readonly onThreadRef?: (target: ThreadTarget, event: MessageTextEvent) => void
  /**
   * Whether a mention or thread reference opens anything (with its handler
   * set). One that does not renders as styled text, not as a link that does
   * nothing. Default: every target does.
   */
  readonly canActivate?: (target: MentionTarget | ThreadTarget) => boolean
  /** A bot command was activated. */
  readonly onBotCommand?: (node: BotCommandNode, event: MessageTextEvent) => void
  /**
   * An in-app link was clicked. The default navigation is prevented when this
   * is set; map `link.href` to a destination with the view package's `parseLink`.
   */
  readonly onAppLink?: (link: AppLink, event: MessageTextLinkEvent) => void
  /**
   * An external link was clicked. Called before the browser follows it; call
   * `event.preventDefault()` to handle it yourself (Electron opens the system browser).
   */
  readonly onExternalLink?: (link: WebLink | MailLink | PhoneLink, event: MessageTextLinkEvent) => void
}

export type MessageTextClassKey =
  | "root"
  | "paragraph"
  | "codeBlock"
  /** The `<code>` inside a code block's `<pre>`: without a font of its own it has the browser's. */
  | "codeBlockText"
  | "quote"
  | "mathBlock"
  | "link"
  | "mention"
  | "threadRef"
  | "botCommand"
  | "math"
  | Mark

export type MessageTextClassNames = Partial<Record<MessageTextClassKey, string>>

export type MessageTextProps = MessageTextHandlers & {
  readonly document: TextDocument
  readonly classNames?: MessageTextClassNames
  /** Phrasing content only (`span`, `br`, `code`), for `summary`, `label`, table cells. Default false. */
  readonly inline?: boolean
}

/**
 * What every node reads: the handlers and class names, as getters over the
 * props, so a node reads the current value where it renders or handles an event.
 */
type Context = MessageTextHandlers & { readonly classNames: MessageTextClassNames; readonly inline: boolean }

/** Text with each line break as `<br>`, for the inline variant. */
const withBreaks = (text: string): JSX.Element => {
  if (!text.includes("\n")) return text
  const parts = text.split(/\r\n|\n/)
  return parts.map((part, index) => (index === 0 ? part : [<br />, part]))
}

const plainText = (text: string): JSX.Element => text

const sameMarks = (a: readonly Mark[], b: readonly Mark[]): boolean =>
  a === b || (a.length === b.length && a.every((mark, index) => mark === b[index]))

/** One mark's element around `content`. */
const markElement = (mark: Mark, ctx: Context, content: JSX.Element): JSX.Element => {
  switch (mark) {
    case "find":
      return (
        <mark class={ctx.classNames.find} data-kind="find">
          {content}
        </mark>
      )
    case "bold":
      return (
        <strong class={ctx.classNames.bold} data-mark="bold">
          {content}
        </strong>
      )
    case "italic":
      return (
        <em class={ctx.classNames.italic} data-mark="italic">
          {content}
        </em>
      )
    case "underline":
      return (
        <u class={ctx.classNames.underline} data-mark="underline">
          {content}
        </u>
      )
    case "strikethrough":
      return (
        <s class={ctx.classNames.strikethrough} data-mark="strikethrough">
          {content}
        </s>
      )
    case "highlight":
      return (
        <mark class={ctx.classNames.highlight} data-mark="highlight">
          {content}
        </mark>
      )
    case "code":
      return (
        <code class={ctx.classNames.code} data-mark="code">
          {content}
        </code>
      )
  }
}

/** Marks are in canonical order: the first is the outermost element. */
const wrapMarks = (marks: readonly Mark[], index: number, ctx: Context, text: () => JSX.Element): JSX.Element => {
  const mark = marks[index]
  if (mark === undefined) return <>{text()}</>
  return markElement(mark, ctx, wrapMarks(marks, index + 1, ctx, text))
}

/** A text run. Appended text updates its text node; the mark elements change only with the marks. */
function Run(props: { run: TextRun; ctx: Context }) {
  const marks = createMemo(() => props.run.marks, { equals: sameMarks })
  const text = () => (props.ctx.inline ? withBreaks(props.run.text) : props.run.text)
  return <>{wrapMarks(marks(), 0, props.ctx, text)}</>
}

function Runs(props: { runs: readonly TextRun[]; ctx: Context }) {
  return (
    <For each={props.runs} keyed={(run) => run.key}>
      {(run) => <Run run={run()} ctx={props.ctx} />}
    </For>
  )
}

/** Code text with its find matches as `<mark data-kind="find">`; plain text without any. */
const codeText = (
  text: string,
  find: readonly FindSpan[] | undefined,
  findClass: string | undefined,
  render: (text: string) => JSX.Element,
): JSX.Element => {
  if (!find || find.length === 0) return render(text)
  const parts: JSX.Element[] = []
  let cursor = 0
  for (const span of find) {
    if (span.start > cursor) parts.push(render(text.slice(cursor, span.start)))
    parts.push(
      <mark class={findClass} data-kind="find">
        {render(text.slice(span.start, span.end))}
      </mark>,
    )
    cursor = span.end
  }
  if (cursor < text.length) parts.push(render(text.slice(cursor)))
  return parts
}

/** The class of each tone. One without a class has the text's own color. */
export type CodeClassNames = { readonly [Tone in CodeTone]?: string | undefined }

const noFind: readonly FindSpan[] = []

/**
 * A code block's text in parts, with their colors (`@inline/chat-ui/code`)
 * and the find matches marked, for a view that draws the block itself
 * (`CodeBlock`). Only a part that is another object than before, or whose
 * matches changed, is drawn again.
 */
export function CodeText(props: {
  parts: readonly CodePart[]
  classNames: CodeClassNames
  find?: readonly FindSpan[] | undefined
  findClass?: string | undefined
}) {
  return (
    <For each={props.parts} keyed={(part) => part.key}>
      {(part) => {
        const find = createMemo(
          () => {
            const { start, text } = part()
            const found = clipFind(props.find, { start, end: start + text.length })
            return found.length === 0 ? noFind : found
          },
          { equals: (a, b) => a === b || (a.length === b.length && a.every((span, i) => span.start === b[i]!.start && span.end === b[i]!.end)) },
        )
        return <>{coloredText(part(), find(), props.classNames, props.findClass)}</>
      }}
    </For>
  )
}

/** A match keeps the color of the find mark: the code's would not be read on it. */
const coloredText = (part: CodePart, find: readonly FindSpan[], classNames: CodeClassNames, findClass: string | undefined): JSX.Element => {
  const elements: JSX.Element[] = []
  let next = 0
  const colored = (from: number, to: number) => {
    let cursor = from
    while (next < part.spans.length && part.spans[next]!.end <= from) next++
    for (; next < part.spans.length && part.spans[next]!.start < to; next++) {
      const span = part.spans[next]!
      const className = classNames[span.tone]
      const end = Math.min(span.end, to)
      if (className) {
        const start = Math.max(span.start, from)
        if (start > cursor) elements.push(part.text.slice(cursor, start))
        // A name, not a call: Solid would watch a call, for each of thousands.
        const text = part.text.slice(start, end)
        elements.push(<span class={className}>{text}</span>)
        cursor = end
      }
      // It goes on behind a match.
      if (span.end > to) break
    }
    if (cursor < to) elements.push(part.text.slice(cursor, to))
  }
  let cursor = 0
  for (const span of find) {
    colored(cursor, span.start)
    elements.push(
      <mark class={findClass} data-kind="find">
        {part.text.slice(span.start, span.end)}
      </mark>,
    )
    cursor = span.end
  }
  colored(cursor, part.text.length)
  return elements
}

/** Mentions, thread references and bot commands: a span, made a keyboard-reachable link when it has a handler. */
function Interactive(props: {
  kind: "mention" | "threadRef" | "botCommand"
  class: string | undefined
  data: Record<`data-${string}`, string | undefined>
  onActivate: ((event: MessageTextEvent) => void) | undefined
  children: JSX.Element
}) {
  return (
    <span
      class={props.class}
      data-kind={props.kind}
      {...props.data}
      role={props.onActivate ? "link" : undefined}
      tabindex={props.onActivate ? 0 : undefined}
      onClick={(event) => props.onActivate?.(event)}
      onKeyDown={(event) => {
        const activate = props.onActivate
        if (!activate || event.key !== "Enter") return
        event.preventDefault()
        activate(event)
      }}
    >
      {props.children}
    </span>
  )
}

function LinkView(props: { node: LinkNode; ctx: Context }) {
  const link = () => props.node.link
  return (
    <a
      class={props.ctx.classNames.link}
      data-kind="link"
      data-link-kind={link().kind}
      href={link().href}
      rel="noopener noreferrer"
      target={link().kind === "web" ? "_blank" : undefined}
      onClick={(event) => {
        const current = link()
        if (current.kind === "app") {
          const onAppLink = props.ctx.onAppLink
          if (!onAppLink) return
          event.preventDefault()
          onAppLink(current, event)
          return
        }
        props.ctx.onExternalLink?.(current, event)
      }}
    >
      <Runs runs={props.node.children} ctx={props.ctx} />
    </a>
  )
}

const mentionData = (target: MentionTarget): Record<`data-${string}`, string | undefined> => {
  switch (target.kind) {
    case "user":
      return { "data-mention": "user", "data-user-id": target.userId }
    case "username":
      return { "data-mention": "username", "data-username": target.username }
    case "group":
      return { "data-mention": "group", "data-group-id": target.groupId }
  }
}

const threadData = (target: ThreadTarget): Record<`data-${string}`, string | undefined> =>
  target.kind === "chat" ? { "data-chat-id": target.chatId } : { "data-space-id": target.spaceId, "data-title": target.title }

const activatable = (ctx: Context, target: MentionTarget | ThreadTarget): boolean => ctx.canActivate?.(target) ?? true

function Inline(props: { node: InlineNode; ctx: Context }) {
  return (
    <Switch>
      <Match when={props.node.kind === "text" ? props.node : undefined}>{(node) => <Run run={node()} ctx={props.ctx} />}</Match>
      <Match when={props.node.kind === "link" ? props.node : undefined}>{(node) => <LinkView node={node()} ctx={props.ctx} />}</Match>
      <Match when={props.node.kind === "mention" ? props.node : undefined}>
        {(node) => (
          <Interactive
            kind="mention"
            class={props.ctx.classNames.mention}
            data={mentionData(node().target)}
            onActivate={
              props.ctx.onMention && activatable(props.ctx, node().target)
                ? (event) => props.ctx.onMention?.(node().target, event)
                : undefined
            }
          >
            <Runs runs={node().children} ctx={props.ctx} />
          </Interactive>
        )}
      </Match>
      <Match when={props.node.kind === "threadRef" ? props.node : undefined}>
        {(node) => (
          <Interactive
            kind="threadRef"
            class={props.ctx.classNames.threadRef}
            data={threadData(node().target)}
            onActivate={
              props.ctx.onThreadRef && activatable(props.ctx, node().target)
                ? (event) => props.ctx.onThreadRef?.(node().target, event)
                : undefined
            }
          >
            <Runs runs={node().children} ctx={props.ctx} />
          </Interactive>
        )}
      </Match>
      <Match when={props.node.kind === "botCommand" ? props.node : undefined}>
        {(node) => (
          <Interactive
            kind="botCommand"
            class={props.ctx.classNames.botCommand}
            data={{ "data-command": node().command }}
            onActivate={props.ctx.onBotCommand ? (event) => props.ctx.onBotCommand?.(node(), event) : undefined}
          >
            <Runs runs={node().children} ctx={props.ctx} />
          </Interactive>
        )}
      </Match>
      <Match when={props.node.kind === "math" ? props.node : undefined}>
        {(node) => (
          <code class={props.ctx.classNames.math} data-kind="math">
            {node().source}
          </code>
        )}
      </Match>
    </Switch>
  )
}

function Inlines(props: { nodes: readonly InlineNode[]; ctx: Context }) {
  return (
    <For each={props.nodes} keyed={(node) => node.key}>
      {(node) => <Inline node={node()} ctx={props.ctx} />}
    </For>
  )
}

/** The empty lines above it that are not drawn: for a copy. */
const blankLines = (node: BlockNode) => node.blankLinesBefore || undefined

function Paragraph(props: { node: ParagraphNode; ctx: Context }) {
  return (
    <p class={props.ctx.classNames.paragraph} data-kind="paragraph" data-blank-lines={blankLines(props.node)} dir={props.node.dir ?? "auto"}>
      <Inlines nodes={props.node.children} ctx={props.ctx} />
    </p>
  )
}

function InlineParagraph(props: { node: ParagraphNode; ctx: Context }) {
  return (
    <span class={props.ctx.classNames.paragraph} data-kind="paragraph" dir={props.node.dir ?? "auto"}>
      <Inlines nodes={props.node.children} ctx={props.ctx} />
    </span>
  )
}

/** The inline variant's blocks: phrasing content only. */
function InlineBlock(props: { node: BlockNode; ctx: Context }) {
  return (
    <Switch>
      <Match when={props.node.kind === "paragraph" ? props.node : undefined}>
        {(node) => <InlineParagraph node={node()} ctx={props.ctx} />}
      </Match>
      <Match when={props.node.kind === "codeBlock" ? props.node : undefined}>
        {(node) => (
          <code class={props.ctx.classNames.codeBlock} data-kind="codeBlock" data-language={node().language} dir="ltr">
            {codeText(node().text, node().find, props.ctx.classNames.find, withBreaks)}
          </code>
        )}
      </Match>
      <Match when={props.node.kind === "quote" ? props.node : undefined}>
        {(node) => (
          <span class={props.ctx.classNames.quote} data-kind="quote" dir={node().dir ?? "auto"}>
            <For each={node().children} keyed={(child) => child.key}>
              {(child, index) => (
                <>
                  <Show when={index() > 0}>
                    <br />
                  </Show>
                  <InlineParagraph node={child()} ctx={props.ctx} />
                </>
              )}
            </For>
          </span>
        )}
      </Match>
      <Match when={props.node.kind === "mathBlock" ? props.node : undefined}>
        {(node) => (
          <code class={props.ctx.classNames.mathBlock} data-kind="mathBlock" dir="ltr">
            {node().source}
          </code>
        )}
      </Match>
    </Switch>
  )
}

/** A block kind this view does not know yet renders as nothing. */
function Block(props: { node: BlockNode; ctx: Context }) {
  return (
    <Switch>
      <Match when={props.node.kind === "paragraph" ? props.node : undefined}>
        {(node) => <Paragraph node={node()} ctx={props.ctx} />}
      </Match>
      <Match when={props.node.kind === "codeBlock" ? props.node : undefined}>
        {(node) => (
          <pre class={props.ctx.classNames.codeBlock} data-kind="codeBlock" data-blank-lines={blankLines(node())} data-language={node().language} dir="ltr">
            <code class={props.ctx.classNames.codeBlockText}>{codeText(node().text, node().find, props.ctx.classNames.find, plainText)}</code>
          </pre>
        )}
      </Match>
      <Match when={props.node.kind === "quote" ? props.node : undefined}>
        {(node) => (
          <blockquote class={props.ctx.classNames.quote} data-kind="quote" data-blank-lines={blankLines(node())} dir={node().dir ?? "auto"}>
            <For each={node().children} keyed={(child) => child.key}>
              {(child) => <Paragraph node={child()} ctx={props.ctx} />}
            </For>
          </blockquote>
        )}
      </Match>
      <Match when={props.node.kind === "mathBlock" ? props.node : undefined}>
        {(node) => (
          <code class={props.ctx.classNames.mathBlock} data-kind="mathBlock" data-blank-lines={blankLines(node())} dir="ltr">
            {node().source}
          </code>
        )}
      </Match>
    </Switch>
  )
}

const emptyClassNames: MessageTextClassNames = {}

/** Renders a message's text document. */
export function MessageText(props: MessageTextProps) {
  const ctx: Context = {
    get classNames() {
      return props.classNames ?? emptyClassNames
    },
    get inline() {
      return !!props.inline
    },
    get onMention() {
      return props.onMention
    },
    get onThreadRef() {
      return props.onThreadRef
    },
    get canActivate() {
      return props.canActivate
    },
    get onBotCommand() {
      return props.onBotCommand
    },
    get onAppLink() {
      return props.onAppLink
    },
    get onExternalLink() {
      return props.onExternalLink
    },
  }
  return (
    <Show
      when={props.inline}
      fallback={
        <div class={ctx.classNames.root} data-kind="messageText" dir={props.document.dir ?? "auto"}>
          <For each={props.document.blocks} keyed={(block) => block.key}>
            {(block) => <Block node={block()} ctx={ctx} />}
          </For>
        </div>
      }
    >
      <span class={ctx.classNames.root} data-kind="messageText" dir={props.document.dir ?? "auto"}>
        <For each={props.document.blocks} keyed={(block) => block.key}>
          {(block, index) => (
            <>
              <Show when={index() > 0}>
                <br data-kind="blockBreak" />
              </Show>
              <InlineBlock node={block()} ctx={ctx} />
            </>
          )}
        </For>
      </span>
    </Show>
  )
}
