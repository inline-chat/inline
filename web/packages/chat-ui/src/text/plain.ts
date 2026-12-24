/**
 * A message as one line of plain text, for the sidebar and notifications.
 *
 * Mentions, thread references and link labels are already the visible text
 * (`@Mo`, the label of a text link), so a preview reads as the message does.
 */

import { ellipsis, graphemeStartAtOrBefore, truncateGraphemes } from "./graphemes"

export const defaultPreviewLength = 160

export type PreviewOptions = {
  /** Maximum grapheme clusters, ellipsis included. Default 160. */
  readonly maxGraphemes?: number
  /** Shown when the text is empty or only whitespace, for example "Photo". Default "". */
  readonly fallback?: string
}

/**
 * Control characters, and the bidirectional embedding, override and isolate
 * controls, which could reorder the rest of a preview line. Line breaks and
 * tabs are handled as whitespace first. Joiners and LRM/RLM stay.
 */
// oxlint-disable-next-line no-control-regex -- removing control characters is the point
const previewNoise = /[\u0000-\u0008\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069\ufeff]/gu
const whitespaceRun = /\s+/gu

/**
 * One line of text for a preview: whitespace (line breaks included) collapsed
 * to single spaces, control and bidi override characters removed, cut on a
 * grapheme boundary with an ellipsis.
 */
export const previewText = (text: unknown, options: PreviewOptions = {}): string => {
  const max = options.maxGraphemes ?? defaultPreviewLength
  const source = typeof text === "string" ? text : ""
  // Bound the work for very long messages before normalizing.
  const bound = max * 8 + 64
  const head = source.length > bound ? source.slice(0, graphemeStartAtOrBefore(source, bound)) : source
  const line = head.replace(previewNoise, "").replace(whitespaceRun, " ").trim()
  if (line.length === 0) return options.fallback ?? ""
  const cut = truncateGraphemes(line, max)
  return cut === line && head.length < source.length ? truncateGraphemes(`${line}${ellipsis}`, max) : cut
}
