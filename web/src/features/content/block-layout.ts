/**
 * What the layout of an agent's blocks follows from, apart from the views:
 * the room above a block, which way blocks read, and a code block's language
 * name. After the Mac's `RichBlockLayoutPlanner` and `RichBlockCodeMetrics`.
 */

import type { RichBlock, RichText } from "@inline/chat-ui"

export type Direction = "ltr" | "rtl"

/** Where a list of blocks stands: it is the message, it is an item of a list, or it is inside another block. */
export type BlockPlace = "root" | "listItem" | "nested"

export type BlockGap = "none" | "edge" | "paragraph" | "listItem" | "block" | "headingAbove" | "headingBelow"

const isParagraph = (block: RichBlock): boolean => block.kind === "paragraph" || block.kind === "fallback"

/** The room above `block`, by what it is and what stands before it. */
export const gapAbove = (block: RichBlock, previous: RichBlock | undefined, place: BlockPlace): BlockGap => {
  if (previous === undefined) return place === "root" && (block.kind === "heading" || isTextCard(block)) ? "edge" : "none"
  if (place === "listItem" && block.kind === "list") return "listItem"
  if (block.kind === "heading") return "headingAbove"
  if (previous.kind === "heading") return "headingBelow"
  return isParagraph(block) && isParagraph(previous) ? "paragraph" : "block"
}

/** A quote or code: a card needs a little more room at the bubble's edge than letters do. */
export const isTextCard = (block: RichBlock): boolean => block.kind === "quote" || block.kind === "code"

/** Blocks that take the bubble's whole width, however little is in them. */
export const claimsWidth = (block: RichBlock): boolean => {
  switch (block.kind) {
    case "code":
    case "table":
    case "diff":
    case "callout":
    case "meter":
    case "form":
    case "widget":
    case "planProposal":
    case "approval":
    case "review":
    case "taskSuggestion":
    case "nextStep":
      return true
    case "steps":
      return block.card
    default:
      return false
  }
}

/** The direction of the first of `texts` that has letters. */
export const textDirection = (...texts: readonly (RichText | undefined)[]): Direction | undefined => {
  for (const text of texts) if (text?.document.dir) return text.document.dir
  return undefined
}

/**
 * The direction blocks read in, from the first letters in them. `dir="auto"`
 * around them can't tell: it skips text that carries its own `dir`, as all of
 * `MessageText` does.
 */
export const blocksDirection = (blocks: readonly RichBlock[]): Direction | undefined => {
  for (const block of blocks) {
    const direction = blockDirection(block)
    if (direction !== undefined) return direction
  }
  return undefined
}

const blockDirection = (block: RichBlock): Direction | undefined => {
  if ("dir" in block && block.dir) return block.dir
  switch (block.kind) {
    case "paragraph":
    case "heading":
    case "footer":
    case "fallback":
      return textDirection(block.text)
    case "list":
      return blocksDirection(block.items.flatMap((item) => item.children))
    case "quote":
      return blocksDirection(block.children)
    case "callout":
      return textDirection(block.title) ?? blocksDirection(block.children)
    case "disclosure":
      return textDirection(block.summary) ?? blocksDirection(block.children)
    case "table":
      return textDirection(...block.header.map((cell) => cell.text), ...block.rows.flatMap((row) => row.map((cell) => cell.text)))
    default:
      return undefined
  }
}

const languageNames: Readonly<Record<string, string>> = {
  bash: "Shell",
  sh: "Shell",
  shell: "Shell",
  zsh: "Shell",
  "c#": "C#",
  csharp: "C#",
  cs: "C#",
  "c++": "C++",
  cpp: "C++",
  css: "CSS",
  golang: "Go",
  html: "HTML",
  javascript: "JavaScript",
  js: "JavaScript",
  json: "JSON",
  jsonc: "JSON",
  jsx: "JSX",
  "objective-c": "Objective-C",
  objc: "Objective-C",
  py: "Python",
  python3: "Python",
  rb: "Ruby",
  rs: "Rust",
  sql: "SQL",
  postgres: "SQL",
  postgresql: "SQL",
  tsx: "TSX",
  typescript: "TypeScript",
  ts: "TypeScript",
  xml: "XML",
  yaml: "YAML",
  yml: "YAML",
}

/** "ts" is TypeScript; a language not known here is named as the sender wrote it, with a capital. */
export const languageName = (language: string): string =>
  languageNames[language.toLowerCase()] ?? language.charAt(0).toUpperCase() + language.slice(1)

/** The lines a `pre` draws: a line break at the end starts no line of its own. */
export const lineCount = (code: string): number => code.replace(/\n$/, "").split("\n").length
