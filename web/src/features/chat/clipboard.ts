/**
 * What leaves the app when messages are copied: their words with bold, links,
 * code and list markers, as plain text and as plain HTML, never the page's own
 * markup (bubbles, colors, buttons). As the Mac's `MessageClipboardDocument`:
 * messages and blocks are a line apart, a heading is bold, and names are added
 * only when several people's messages are copied together.
 *
 * Whole messages are read from their rows, which need not be on the page
 * (`rowContent`); a text selection from the page (`selectedContent`).
 */

import { buildBlockTree, clipEntities, rangeSpan, safeLink } from "@inline/chat-ui"
import { contentToHtml, nodeToContent, type PastedContent, type UrlPolicy } from "@inline/composer"
import type { ContentBlock, MessageRow, TextRange } from "@inline/core-protocol"

/** What a copy writes. */
export type Clip = { readonly text: string; readonly html: string }

const safeUrl: UrlPolicy = (url) => safeLink(url, { bareDomain: true })?.href ?? null

type EntityOf = PastedContent["entities"][number]

export const toClip = (content: PastedContent): Clip => ({ text: content.text, html: contentToHtml(content) })

const joined = (parts: readonly (PastedContent | undefined)[], separator: string): PastedContent => {
  let text = ""
  const entities: EntityOf[] = []
  for (const part of parts) {
    if (!part || part.text.trim() === "") continue
    if (text) text += separator
    for (const entity of part.entities) entities.push({ ...entity, offset: entity.offset + text.length })
    text += part.text
  }
  return { text, entities }
}

const plain = (text: string): PastedContent => ({ text, entities: [] })

/** The content with one more entity over all of it. */
const all = (content: PastedContent, entity: Pick<EntityOf, "type" | "language">): PastedContent => ({
  text: content.text,
  entities: [{ ...entity, offset: 0, length: content.text.length }, ...content.entities],
})

const isRange = (value: unknown): value is TextRange =>
  typeof value === "object" && value !== null && "offset" in value && "length" in value

const blockContent = (row: Pick<MessageRow, "text" | "entities">, block: ContentBlock, depth = 0): PastedContent | undefined => {
  const cut = (range: TextRange | undefined): PastedContent | undefined => {
    const span = rangeSpan(row.text, range)
    return span && { text: row.text.slice(span.start, span.end), entities: clipEntities(row.entities, span) as EntityOf[] }
  }
  const literal = (range: TextRange | undefined, language?: string) => {
    const text = cut(range)?.text
    return text ? all(plain(text), { type: "pre", ...(language ? { language } : {}) }) : undefined
  }
  const within = (blocks: readonly ContentBlock[], at = depth) => joined(blocks.map((child) => blockContent(row, child, at)), "\n")
  switch (block.kind) {
    case "paragraph":
    case "footer":
    case "math":
      return cut(block.text)
    case "heading": {
      const text = cut(block.text)
      return text && all(text, { type: "bold" })
    }
    case "code":
      return literal(block.text, block.language)
    case "diff":
      return joined([cut(block.path), literal(block.text)], "\n")
    case "list":
      return joined(
        block.items.map((item, index) => {
          const marker = item.checked !== undefined ? (item.checked ? "☑" : "☐") : block.style === "ordered" ? `${(block.start ?? 1) + index}.` : "•"
          const content = within(item.children, depth + 1)
          return content.text ? joined([plain(`${"  ".repeat(depth)}${marker}`), content], " ") : undefined
        }),
        "\n",
      )
    case "table":
      return joined(block.rows.map((cells) => cells.map(cut).reduce<PastedContent>((line, cell, index) => {
        const start = line.text.length + (index > 0 ? 1 : 0)
        return {
          text: `${line.text}${index > 0 ? "\t" : ""}${cell?.text ?? ""}`,
          entities: [...line.entities, ...(cell?.entities ?? []).map((entity) => ({ ...entity, offset: entity.offset + start }))],
        }
      }, plain(""))), "\n")
    case "quote": {
      const content = within(block.children)
      return content.text ? all(content, { type: "blockquote" }) : undefined
    }
    case "fields":
      return joined(block.fields.map(({ label, value }) => joined([cut(label), cut(value)], ": ")), "\n")
    case "separator":
    case "image":
    case "album":
      return undefined
    default: {
      // A card: every text it has, a line each.
      const parts: (PastedContent | undefined)[] = []
      const read = (value: unknown): void => {
        if (Array.isArray(value)) value.forEach(read)
        else if (isRange(value)) parts.push(cut(value))
        else if (typeof value === "object" && value !== null) {
          if ("kind" in value && "children" in value) parts.push(blockContent(row, value as ContentBlock, depth))
          else Object.values(value).forEach(read)
        }
      }
      for (const [key, value] of Object.entries(block)) {
        if (key === "children") parts.push(within(value as ContentBlock[]))
        else read(value)
      }
      return joined(parts, "\n")
    }
  }
}

const safeLinks = ({ text, entities }: PastedContent): PastedContent => ({
  text,
  entities: entities.flatMap((entity) => {
    if (entity.type !== "textUrl") return [entity]
    const url = safeUrl(entity.url ?? "")
    return url ? [{ ...entity, url }] : []
  }),
})

/** All a message says, as it reads on screen. */
export const rowContent = (row: MessageRow): PastedContent => {
  // The same rule as the view's: blocks it refuses are drawn as their text.
  const blocks = row.blocks && buildBlockTree(row) ? joined(row.blocks.map((block) => blockContent(row, block)), "\n\n") : undefined
  return safeLinks(blocks?.text ? blocks : { text: row.text, entities: [...(row.entities ?? [])] })
}

/** Messages in the order given. The sender is named whenever it changes, when several people wrote them. */
export const rowsContent = (rows: readonly MessageRow[], nameOf: (row: MessageRow) => string): PastedContent => {
  const written = rows.flatMap((row) => {
    const content = rowContent(row)
    return content.text.trim() ? [{ row, content }] : []
  })
  const names = new Set(written.map(({ row }) => row.fromId)).size > 1
  return joined(
    written.map(({ row, content }, index) =>
      names && row.fromId !== written[index - 1]?.row.fromId ? joined([all(plain(`${nameOf(row)}:`), { type: "bold" }), content], "\n") : content,
    ),
    "\n\n",
  )
}

/** The words of messages on the page: a message's text, and the blocks of an agent's. Names, times and reactions are not. */
const WORDS = '[data-message-bubble] div[data-kind="messageText"], [data-message-bubble] [data-block]'
const NOT_COPIED = 'button, figcaption, [aria-hidden="true"], details:not([open]) > :not(summary)'
const FIELDS = "input, textarea, select, [contenteditable]:not([contenteditable='false'])"
/** Kept around a part of them, for its formatting. */
const FORMATS = "a, b, strong, i, em, u, s, del, code, ul, ol"

/**
 * The marker of each list item in `clone`, a copy of `part`, stays in its
 * `data-marker` alone: not on an item selected from its middle, nor on the
 * only one there is. An item whose words are not selected goes.
 */
const keepMarkers = (clone: Element | DocumentFragment, part: Range) => {
  const markOf = (item: Element) => item.querySelector(":scope > [data-list-mark]")
  const items = [...clone.querySelectorAll("li[data-marker]")]
  const marked = new Set(items.filter(markOf))
  for (const item of items) {
    markOf(item)?.remove()
    if (!item.textContent?.trim()) item.remove()
  }
  const alone = items.filter((item) => clone.contains(item)).length === 1
  // The items the selection starts in: the first ones of the copy, from the outside in.
  const { startContainer, commonAncestorContainer: common } = part
  const sources: Element[] = []
  for (let node = startContainer; node !== common && node.parentNode; node = node.parentNode) {
    if (node instanceof Element && node.matches("li[data-marker]")) sources.unshift(node)
  }
  sources.forEach((source, index) => {
    const item = items[index]
    if (!item || marked.has(item)) return
    const before = part.cloneRange()
    before.setStart(source, 0)
    before.setEnd(startContainer, part.startOffset)
    if (alone || before.toString().trim() !== (markOf(source)?.textContent ?? "").trim()) item.removeAttribute("data-marker")
  })
}

/**
 * The words of the page's text selection inside `area`, or undefined when the
 * browser's own copy is right: nothing selected there, a field, or one block
 * of code.
 */
export const selectedContent = (area: HTMLElement): PastedContent | undefined => {
  const selection = area.ownerDocument.getSelection()
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) return undefined
  const range = selection.getRangeAt(0)
  const common = range.commonAncestorContainer
  const around = common instanceof Element ? common : common.parentElement
  if (!around || !range.intersectsNode(area) || around.closest(`${FIELDS}, pre, [data-block="diff"]`)) return undefined
  const pieces: PastedContent[] = []
  for (const words of area.querySelectorAll<HTMLElement>(WORDS)) {
    if (!range.intersectsNode(words) || words.parentElement?.closest("[data-block]")) continue
    const part = range.cloneRange()
    if (!words.contains(part.startContainer)) part.setStart(words, 0)
    if (!words.contains(part.endContainer)) part.setEnd(words, words.childNodes.length)
    let clone: Element | DocumentFragment = part.cloneContents()
    const top = part.commonAncestorContainer
    for (let node = top instanceof Element ? top : top.parentElement; node && node !== words; node = node.parentElement) {
      if (!node.matches(FORMATS)) continue
      const outer = node.cloneNode(false) as Element
      outer.append(clone)
      clone = outer
    }
    keepMarkers(clone, part)
    for (const block of clone.querySelectorAll<HTMLElement>("[data-blank-lines]")) {
      if (block.previousElementSibling) block.before("\n".repeat(Number(block.dataset["blankLines"])))
    }
    // A formula of its own has a line of its own.
    for (const formula of clone.querySelectorAll('[data-kind="mathBlock"]')) {
      const line = area.ownerDocument.createElement("div")
      formula.replaceWith(line)
      line.append(formula)
    }
    // A diff's lines, a block each.
    for (const line of clone.querySelectorAll("pre > span")) line.append("\n")
    for (const element of clone.querySelectorAll(NOT_COPIED)) element.remove()
    const content = nodeToContent(clone, safeUrl)
    if (content.text) pieces.push(words.dataset["block"] === "heading" ? all(content, { type: "bold" }) : content)
  }
  return pieces.length > 0 ? joined(pieces, "\n\n") : undefined
}
