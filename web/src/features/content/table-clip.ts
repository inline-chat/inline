/**
 * A table as it is copied: its words in Markdown as the plain text, and a real
 * table with its bold, links and code as the HTML, which spreadsheets,
 * documents and mail paste as cells. The HTML is for the clipboard only, never
 * for the page.
 */

import type { InlineNode, TableBlock, TableCell, TextDocument, TextRun } from "@inline/chat-ui"
import { contentToHtml, type PastedContent } from "@inline/composer"

const markdownRules: Record<TableBlock["alignments"][number], string> = { start: "---", left: ":---", center: ":---:", right: "---:" }

type Formats = PastedContent["entities"]

const runFormats = (run: TextRun): Formats =>
  run.marks.flatMap((type) => (type === "find" || type === "highlight" ? [] : [{ type, offset: run.start, length: run.end - run.start }]))

const inlineFormats = (node: InlineNode): Formats => {
  if (node.kind === "math") return []
  if (node.kind === "text") return runFormats(node)
  const link = node.kind === "link" ? [{ type: "textUrl" as const, offset: node.start, length: node.end - node.start, url: node.link.href }] : []
  return [...link, ...node.children.flatMap(runFormats)]
}

const formats = (document: TextDocument): Formats =>
  document.blocks
    .flatMap((block) => (block.kind === "paragraph" ? [block] : block.kind === "quote" ? block.children : []))
    .flatMap((paragraph) => paragraph.children.flatMap(inlineFormats))

/** `direction`: the one it is shown in, which can come from its words alone. */
export const tableClip = (table: TableBlock, direction?: "ltr" | "rtl"): { readonly text: string; readonly html: string } => {
  const line = (cells: readonly string[]) => `| ${cells.join(" | ")} |`
  // A bar would end the cell, and a line break the row.
  const markdown = (cell: TableCell) => cell.text.document.text.replace(/\|/g, "\\|").replace(/\s*\n\s*/g, " ")
  const html = (cells: readonly TableCell[], tag: "th" | "td") => {
    const all = cells.map((cell, column) => {
      const alignment = table.alignments[column] ?? "start"
      const style = alignment === "start" ? "" : ` style="text-align: ${alignment}"`
      return `<${tag}${style}>${contentToHtml({ text: cell.text.document.text, entities: formats(cell.text.document) })}</${tag}>`
    })
    return `<tr>${all.join("")}</tr>`
  }
  return {
    text: [
      line(table.header.map(markdown)),
      line(table.header.map((_, column) => markdownRules[table.alignments[column] ?? "start"])),
      ...table.rows.map((row) => line(row.map(markdown))),
    ].join("\n"),
    html: `<table${direction ? ` dir="${direction}"` : ""}><thead>${html(table.header, "th")}</thead><tbody>${table.rows.map((row) => html(row, "td")).join("")}</tbody></table>`,
  }
}
