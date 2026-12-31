import {
  readInternal,
  type ClipboardContent,
  type HtmlParser,
  type InternalClipboard,
  type PastedContent,
  type UrlPolicy,
} from "./internal"
import { markKey, normalizeEntities, normalizeText, type ComposerEntity, type Mark, type MarkType } from "./model"

/**
 * Clipboard to model: HTML and plain text become `{ text, entities }`.
 * Nothing from the clipboard is ever inserted as HTML. The HTML is parsed
 * into an inert document (no scripts run, nothing loads) and walked; only
 * text, line structure and a fixed set of formatting survive:
 *
 * - bold (`b`, `strong`, `font-weight` 600 or more), italic (`i`, `em`,
 *   `font-style: italic`), underline (`u`, `ins`, `text-decoration`),
 *   strikethrough (`s`, `strike`, `del`, `text-decoration`), inline code
 *   (`code`, `kbd`, `samp`, `tt`), code blocks (`pre`), and links (`a[href]`
 *   whose URL the injected policy accepts);
 * - line breaks and indentation of the source stay where its `white-space`
 *   says the page shows them (VS Code, a message copied from this app);
 * - blocks and `br` become line breaks; list items get a bullet or number;
 *   table cells are separated by tabs;
 * - everything else (scripts, styles, images, frames, forms, comments,
 *   hidden elements, attributes) is dropped.
 *
 * Hidden means hidden from layout: `display: none`, `visibility: hidden`,
 * the `hidden` attribute and `mso-hide: all`, as the browser's own plain-text
 * copy leaves them out. Text that is only made invisible (zero font size,
 * `opacity: 0`, the background's color, off screen, clipped) is kept as
 * plain visible text on purpose: no style survives a paste, so the user sees
 * all of it in the composer before sending (tests: "text hidden by styling").
 *
 * Text then goes through `normalizeText`: line endings become `\n`,
 * non-breaking spaces become spaces, control characters are removed, and the
 * zero-width non-joiner (U+200C) that Persian depends on is kept.
 */

export type PasteOptions = {
  /** The app's link allowlist (owned by `chat-ui`). */
  safeUrl: UrlPolicy
  /** Paste and match style: ignore HTML and internal content. */
  plain?: boolean
  /** Defaults to `defaultHtmlParser`. */
  parseHtml?: HtmlParser
  /**
   * Recognizes the composer's own payloads (`./internal`). Default
   * `documentClipboard`: only this document's. The web app passes one keyed
   * with a per-browser secret so its tabs honor each other's copies.
   */
  clipboard?: InternalClipboard
}

/** `Document.parseHTML` (the HTML Sanitizer API), which TypeScript's DOM types do not have yet. */
type SafeParser = { parseHTML?: (html: string, options: { sanitizer: object }) => Document }

/**
 * The page's own HTML parsers, into an inert document.
 *
 * `Document.parseHTML` first: it always drops scripts, event handlers and
 * `javascript:` links, so the production policy
 * (`require-trusted-types-for 'script'`) lets it take a plain string. The
 * empty `sanitizer` keeps the rest (inline styles carry the formatting).
 *
 * `DOMParser` where a browser lacks it. Engines that enforce Trusted Types
 * refuse it a plain string and this returns `null`, so paste falls back to
 * plain text there. No policy is made for it: that would widen the content
 * policy.
 */
export const defaultHtmlParser: HtmlParser = (html) => {
  const page = globalThis as { Document?: SafeParser; DOMParser?: typeof DOMParser }
  try {
    if (page.Document?.parseHTML) return page.Document.parseHTML(html, { sanitizer: {} })
    return page.DOMParser ? new page.DOMParser().parseFromString(html, "text/html") : null
  } catch {
    return null
  }
}

export const sanitizePaste = (content: ClipboardContent, options: PasteOptions): PastedContent => {
  if (!options.plain && content.internal) {
    const internal = readInternal(content.internal, options.safeUrl, options.clipboard)
    if (internal) return internal
  }
  const plain = content.text ?? ""
  if (!options.plain && content.html) {
    const doc = (options.parseHtml ?? defaultHtmlParser)(content.html)
    if (doc) {
      const fromHtml = htmlDocumentToContent(doc, options.safeUrl)
      if (fromHtml.text.trim() !== "" || plain.trim() === "") return fromHtml
    }
  }
  return { text: normalizeText(plain).text, entities: [] }
}

// ---------------------------------------------------------------------------
// HTML

const skipped: ReadonlySet<string> = new Set([
  "applet", "area", "audio", "base", "button", "canvas", "datalist", "embed", "frame", "frameset",
  "head", "iframe", "img", "input", "link", "map", "math", "meta", "noembed", "noframes",
  "noscript", "object", "option", "param", "picture", "script", "select", "source", "style",
  "svg", "template", "textarea", "title", "track", "video",
])

const blocks: ReadonlySet<string> = new Set([
  "address", "article", "aside", "blockquote", "body", "center", "dd", "details", "dialog", "div",
  "dl", "dt", "fieldset", "figcaption", "figure", "footer", "form", "h1", "h2", "h3", "h4", "h5",
  "h6", "header", "hgroup", "hr", "li", "main", "nav", "ol", "p", "pre", "section", "summary",
  "table", "tbody", "tfoot", "thead", "tr", "ul", "caption",
])

const tagMarks: Readonly<Record<string, MarkType>> = {
  b: "bold",
  strong: "bold",
  i: "italic",
  em: "italic",
  u: "underline",
  ins: "underline",
  s: "strikethrough",
  strike: "strikethrough",
  del: "strikethrough",
  code: "code",
  kbd: "code",
  samp: "code",
  tt: "code",
}

const parseStyle = (style: string | null): Map<string, string> => {
  const map = new Map<string, string>()
  if (!style) return map
  for (const part of style.split(";")) {
    const colon = part.indexOf(":")
    if (colon < 0) continue
    const key = part.slice(0, colon).trim().toLowerCase()
    const value = part.slice(colon + 1).trim().toLowerCase().replace(/\s*!important$/, "")
    if (key) map.set(key, value)
  }
  return map
}

const ELEMENT = 1
const TEXT = 3
const CDATA = 4

/** What the page keeps of its own white space: all of it (`pre`), its line breaks (`lines`), or neither. */
type Space = "pre" | "lines" | "none"

/** `white-space`, and `white-space-collapse`, which some apps write instead. Anything else leaves the parent's. */
const spaces: Readonly<Record<string, Space>> = {
  pre: "pre",
  "pre-wrap": "pre",
  "break-spaces": "pre",
  preserve: "pre",
  "pre-line": "lines",
  "preserve-breaks": "lines",
  normal: "none",
  nowrap: "none",
  collapse: "none",
  initial: "none",
}

type Frame = {
  marks: Map<string, Mark>
  /** Inside a `<pre>`: a code block, whatever its style says. */
  pre: boolean
  space: Space
  inLink: boolean
}

type ListState = { ordered: boolean; next: number }

class Walker {
  out = ""
  entities: ComposerEntity[] = []
  private atLineStart = true
  private pendingBreak = false
  private pendingSpace = false
  private lastMarks: Map<string, Mark> = new Map()
  private lists: ListState[] = []
  private visited = 0
  /** Where a list item's marker or a cell's tab ends: a paragraph right after it (`<li><p>`, as Google Docs writes) stays on its line. */
  private leadEnd = -1
  private rowStart = 0

  /** `ours`: this app's own markup, whose list items say their marker (`data-marker`). */
  constructor(
    private readonly safeUrl: UrlPolicy,
    private readonly ours = false,
  ) {}

  private breakLine() {
    if (this.out.length === this.leadEnd) return
    if (this.out.length > 0 && !this.out.endsWith("\n")) this.pendingBreak = true
    this.pendingSpace = false
  }

  private flushBreak() {
    if (this.pendingBreak) {
      this.out += "\n"
      this.atLineStart = true
      this.pendingBreak = false
      this.pendingSpace = false
    }
  }

  private emit(text: string, marks: Map<string, Mark>) {
    if (text.length === 0) return
    this.flushBreak()
    if (this.pendingSpace && !this.atLineStart) {
      const start = this.out.length
      this.out += " "
      for (const [key, mark] of marks) {
        if (this.lastMarks.has(key)) this.pushMark(mark, start, 1)
      }
    }
    this.pendingSpace = false
    const start = this.out.length
    this.out += text
    for (const mark of marks.values()) this.pushMark(mark, start, text.length)
    this.lastMarks = marks
    this.atLineStart = text.endsWith("\n")
  }

  private pushMark(mark: Mark, offset: number, length: number) {
    const entity: ComposerEntity = { type: mark.type, offset, length }
    if (mark.url !== undefined) entity.url = mark.url
    if (mark.language !== undefined) entity.language = mark.language
    this.entities.push(entity)
  }

  private lineBreak() {
    this.flushBreak()
    this.pendingSpace = false
    this.emit("\n", new Map())
  }

  private text(raw: string, frame: Frame) {
    if (frame.pre || frame.space === "pre") {
      this.emit(raw.replace(/\r\n?/g, "\n"), frame.marks)
      return
    }
    if (frame.space === "lines" && /[\r\n]/.test(raw)) {
      raw.split(/\r\n?|\n/).forEach((line, index) => {
        if (index > 0) this.lineBreak()
        this.text(line, frame)
      })
      return
    }
    const collapsed = raw.replace(/[ \t\n\r\f]+/g, " ")
    if (collapsed === "") return
    const leading = collapsed.startsWith(" ")
    const trailing = collapsed.endsWith(" ") && collapsed.length > 1
    let core = collapsed
    if (leading) core = core.slice(1)
    if (core.endsWith(" ")) core = core.slice(0, -1)
    if (leading && !this.atLineStart && this.out.length > 0) this.pendingSpace = true
    if (core === "") return
    // Nothing but non-breaking spaces at the start of a line is how Word and
    // others draw an empty paragraph: keep it as an empty line.
    if ((this.atLineStart || this.pendingBreak) && /^[\s\u00A0]*$/.test(core)) {
      this.flushBreak()
      this.emit("\n", new Map())
      return
    }
    this.emit(core, frame.marks)
    if (trailing) this.pendingSpace = true
  }

  walk(node: Node, frame: Frame) {
    if (++this.visited > 200_000) return
    if (node.nodeType === TEXT || node.nodeType === CDATA) {
      this.text(node.nodeValue ?? "", frame)
      return
    }
    if (node.nodeType !== ELEMENT) {
      // Documents and fragments recurse; comments and the rest are dropped.
      if (node.nodeType === 9 || node.nodeType === 11) this.children(node, frame)
      return
    }
    const el = node as Element
    const tag = el.localName.toLowerCase()
    if (skipped.has(tag)) return
    if (el.hasAttribute("hidden")) return
    const style = parseStyle(el.getAttribute("style"))
    if (style.get("display") === "none" || style.get("visibility") === "hidden" || style.get("mso-hide") === "all") {
      return
    }

    if (tag === "br") {
      if (!endsCell(el)) this.lineBreak()
      return
    }

    const marks = new Map(frame.marks)
    let pre = frame.pre
    let inLink = frame.inLink
    const space = spaces[style.get("white-space") ?? style.get("white-space-collapse") ?? ""] ?? frame.space
    const add = (mark: Mark) => marks.set(markKey(mark), mark)
    const removeType = (type: MarkType) => {
      for (const [key, mark] of marks) if (mark.type === type) marks.delete(key)
    }

    const tagMark = tagMarks[tag]
    if (tagMark && !(tagMark === "code" && pre)) add({ type: tagMark })
    const weight = style.get("font-weight")
    if (weight !== undefined) {
      const numeric = Number.parseInt(weight, 10)
      if (weight === "bold" || weight === "bolder" || numeric >= 600) add({ type: "bold" })
      else if (weight === "normal" || weight === "lighter" || numeric > 0) removeType("bold")
    }
    const fontStyle = style.get("font-style")
    if (fontStyle === "italic" || fontStyle === "oblique") add({ type: "italic" })
    else if (fontStyle === "normal") removeType("italic")
    const decoration = `${style.get("text-decoration") ?? ""} ${style.get("text-decoration-line") ?? ""}`
    if (decoration.includes("underline") && !inLink) add({ type: "underline" })
    if (decoration.includes("line-through")) add({ type: "strikethrough" })

    if (tag === "a") {
      const href = el.getAttribute("href")
      const url = href ? this.safeUrl(href.trim()) : null
      if (url) {
        removeType("textUrl")
        add({ type: "textUrl", url })
        removeType("underline")
        inLink = true
      }
    }
    if (tag === "pre") {
      pre = true
      removeType("code")
      const language = languageOf(el)
      add(language ? { type: "pre", language } : { type: "pre" })
    }

    const isBlock = blocks.has(tag)
    if (isBlock) this.breakLine()

    if (tag === "ul" || tag === "ol") {
      const start = Number.parseInt(el.getAttribute("start") ?? "1", 10)
      this.lists.push({ ordered: tag === "ol", next: Number.isFinite(start) ? start : 1 })
    }
    if (tag === "li") {
      const list = this.lists[this.lists.length - 1]
      this.flushBreak()
      const own = this.ours ? (el.getAttribute("data-marker") ?? "") : null
      const bullet = own !== null ? own && `${own} ` : list?.ordered ? `${list.next++}. ` : "• "
      // Two spaces a level: a list inside a list stays inside it.
      this.emit("  ".repeat(Math.max(0, this.lists.length - 1)) + bullet, new Map())
      this.leadEnd = this.out.length
    }
    if (tag === "tr") this.rowStart = this.out.length
    if ((tag === "td" || tag === "th") && el.previousElementSibling) {
      // The end of a paragraph in the cell before is not the end of the row's line.
      if (this.out.length > this.rowStart) this.pendingBreak = false
      this.flushBreak()
      this.emit("\t", new Map())
      this.leadEnd = this.out.length
    }

    // What editors put in an empty cell, a line break or a non-breaking space, is not text of the row.
    const isCell = tag === "td" || tag === "th"
    if (!isCell || el.textContent?.trim()) this.children(el, { marks, pre, space, inLink })
    // An empty item or cell still ends its line.
    if (tag === "li" || isCell) this.leadEnd = -1

    if (tag === "ul" || tag === "ol") this.lists.pop()
    if (isBlock) this.breakLine()
  }

  private children(node: Node, frame: Frame) {
    for (let child = node.firstChild; child; child = child.nextSibling) this.walk(child, frame)
  }
}

/** Whether nothing follows this line break in its table cell: the cell ends there anyway. */
const endsCell = (br: Element): boolean => {
  if (!br.closest("td, th")) return false
  for (let node: Element = br; !node.matches("td, th"); node = node.parentElement!) {
    for (let next = node.nextSibling; next; next = next.nextSibling) if (next.textContent?.trim()) return false
  }
  return true
}

const languageOf = (pre: Element): string | undefined => {
  const candidates = [pre.getAttribute("class"), pre.querySelector("code")?.getAttribute("class")]
  for (const value of candidates) {
    const match = value ? /(?:^|\s)(?:language|lang)-([\w+#.-]{1,32})/.exec(value) : null
    if (match) return match[1]
  }
  return undefined
}

/** Walk a parsed HTML document into text and entities. */
export const htmlDocumentToContent = (doc: Document, safeUrl: UrlPolicy): PastedContent =>
  walked(doc.body ?? doc.documentElement, new Walker(safeUrl), "none")

/** Part of a message drawn by this app (which keeps its line breaks and spaces), as text and entities. */
export const nodeToContent = (node: Node, safeUrl: UrlPolicy): PastedContent => walked(node, new Walker(safeUrl, true), "pre")

const walked = (root: Node | null, walker: Walker, space: Space): PastedContent => {
  if (root) walker.walk(root, { marks: new Map(), pre: false, space, inLink: false })
  // Drop leading and trailing line breaks left by block boundaries.
  let text = walker.out
  let entities = walker.entities
  const lead = /^\n+/.exec(text)?.[0].length ?? 0
  if (lead > 0) {
    text = text.slice(lead)
    entities = entities.map((e) => ({ ...e, offset: e.offset - lead }))
  }
  text = text.replace(/\n+$/, "")
  const clean = normalizeText(text, entities)
  const normalized = normalizeEntities(clean.text, clean.entities)
  return {
    text: clean.text,
    // A link whose text is its own URL is left to the server's URL detection.
    entities: normalized.filter(
      (e) => !(e.type === "textUrl" && clean.text.slice(e.offset, e.offset + e.length) === e.url),
    ),
  }
}

// ---------------------------------------------------------------------------
// The way out: what other apps get of a copy

/** Tag (and attributes) per entity; the rest goes out as its text. The link was accepted by the URL policy when it was made. */
const openTag = (entity: ComposerEntity): string | undefined => {
  switch (entity.type) {
    case "bold":
      return "b"
    case "italic":
      return "i"
    case "underline":
      return "u"
    case "strikethrough":
      return "s"
    case "code":
    case "pre":
    case "blockquote":
      return entity.type
    case "textUrl":
      return `a href="${escapeHtml(entity.url ?? "")}"`
    default:
      return undefined
  }
}

const escapeHtml = (text: string): string =>
  text.replace(/[&<>"]/g, (character) => `&${{ "&": "amp", "<": "lt", ">": "gt", '"': "quot" }[character]!};`)

/** Copied text as plain HTML for other apps: tags for the formatting, no classes or styles. `sanitizePaste` reads it back. */
export const contentToHtml = ({ text, entities }: PastedContent): string => {
  const marks = entities.flatMap((entity) => {
    const tag = openTag(entity)
    return tag ? [{ tag, code: entity.type === "pre", block: entity.type === "pre" || entity.type === "blockquote", from: entity.offset, to: entity.offset + entity.length }] : []
  })
  // Indentation and runs of spaces, which HTML would fold. Not in code, where such a space breaks what is pasted.
  const spaced = text.replace(/^ | (?= )/gm, "\u00A0")
  const cuts = [...new Set([0, text.length, ...marks.flatMap((mark) => [mark.from, mark.to])])].sort((a, b) => a - b)
  let out = ""
  let open: typeof marks = []
  cuts.forEach((at, index) => {
    // Marks may cross: close from the first one that ends, and open again the ones still running.
    const kept = open.findIndex((mark) => mark.to <= at)
    const closed = kept < 0 ? [] : open.splice(kept)
    for (const mark of closed.reverse()) out += `</${mark.tag.split(" ")[0]}>`
    const opened = marks.filter((mark) => mark.from <= at && mark.to > at && !open.includes(mark))
    for (const mark of opened) out += `<${mark.tag}>`
    open = [...open, ...opened]
    const code = open.some((mark) => mark.code)
    const run = escapeHtml((code ? text : spaced).slice(at, cuts[index + 1] ?? at))
    // A block ends its line itself.
    const ended = !code && closed.some((mark) => mark.block) ? run.replace(/^\n/, "") : run
    out += code ? run : ended.replace(/\n/g, "<br>")
  })
  return out
}
