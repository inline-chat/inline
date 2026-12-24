/**
 * A built document as plain text: what a copy puts on the clipboard, and its
 * one-line preview. Apart from `plain.ts` because only later code uses it.
 */

import { previewText, type PreviewOptions } from "./plain"
import type { BlockNode, InlineNode, ParagraphNode, TextDocument } from "./types"

/** The preview of a built document. Same rules as `previewText`. */
export const documentPreview = (document: TextDocument, options: PreviewOptions = {}): string =>
  previewText(documentText(document), options)

export type CopyOptions = {
  /**
   * Append ` (url)` after a link whose label is not its URL, so a paste keeps
   * where it pointed. Default false: the Mac copies the visible text.
   */
  readonly linkTargets?: boolean
}

const inlineText = (node: InlineNode, options: CopyOptions): string => {
  switch (node.kind) {
    case "text":
      return node.text
    case "math":
      return node.source
    case "link": {
      const label = node.children.map((child) => child.text).join("")
      if (!options.linkTargets) return label
      const target = node.link.kind === "mail" ? node.link.address : node.link.kind === "phone" ? node.link.number : node.link.href
      return sameTarget(label, node.link.href, target) ? label : `${label} (${target})`
    }
    case "mention":
    case "threadRef":
    case "botCommand":
      return node.children.map((child) => child.text).join("")
  }
}

const sameTarget = (label: string, href: string, target: string): boolean => {
  const trimmed = label.trim()
  if (trimmed === target || trimmed === href) return true
  // `example.com` labels a link that normalizes to `https://example.com/`.
  const bare = href.replace(/^https?:\/\//, "").replace(/\/$/, "")
  return trimmed.replace(/\/$/, "") === bare
}

const paragraphText = (paragraph: ParagraphNode, options: CopyOptions): string =>
  paragraph.children.map((child) => inlineText(child, options)).join("")

const blockText = (block: BlockNode, options: CopyOptions): string => {
  switch (block.kind) {
    case "paragraph":
      return paragraphText(block, options)
    case "codeBlock":
      return block.text
    case "mathBlock":
      return block.source
    case "quote":
      return joinBlocks(block.children, options)
    default:
      return ""
  }
}

const joinBlocks = (blocks: readonly BlockNode[], options: CopyOptions): string => {
  let out = ""
  blocks.forEach((block, index) => {
    if (index > 0) out += "\n".repeat(1 + block.blankLinesBefore)
    out += blockText(block, options)
  })
  return out
}

/**
 * The document's visible text, blocks separated by their line breaks. For a
 * message without blank-only lines, this is the message text.
 */
export const documentText = (document: TextDocument, options: CopyOptions = {}): string =>
  joinBlocks(document.blocks, options)

/** The text a "Copy text" action puts on the clipboard. */
export const copyText = (document: TextDocument, options: CopyOptions = {}): string => documentText(document, options)
