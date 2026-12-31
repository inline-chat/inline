/**
 * Code cut into parts of some lines each, with their colors. A part is kept
 * as the same object while its text is, so when code grows at its end (an
 * answer that streams) only the last part is read and drawn again.
 */

import type { CodeLanguage } from "./languages"
import { type CodeSpan, type LexLine, type LexState, lexers, Spans } from "./lexer"

export type CodePart = {
  /** Its place in the code, for a keyed list. */
  readonly key: string
  readonly start: number
  /** Whole lines, with their breaks. */
  readonly text: string
  /** Over the part's own text, in order, and apart from each other. */
  readonly spans: readonly CodeSpan[]
}

/** A part with what was open where it starts and is open at its end, once it was read for colors. */
export type ReadPart = CodePart & { readonly before?: LexState; readonly after?: LexState }

const PART_LINES = 32
const PART_LENGTH = 2_000
/** A line this long is data, not something to read: it stays plain, and is not read again for each letter that comes. */
const MAX_LINE = 5_000

/**
 * The code's parts, all of it, with the colors of about `budget` characters
 * more than `before` has: the parts of an earlier text of the same block, of
 * which those that still hold are kept.
 */
export const readCode = (
  code: string,
  language: CodeLanguage,
  before: readonly ReadPart[],
  budget: number,
): { readonly parts: readonly ReadPart[]; readonly complete: boolean } => {
  const lex = lexers[language]
  const parts: ReadPart[] = []
  let state: LexState | undefined = ""
  let left = budget
  for (let start = 0; start < code.length; ) {
    const end = partEnd(code, start)
    const old = before[parts.length]
    let part: ReadPart | undefined = old && old.start === start && old.text.length === end - start && code.startsWith(old.text, start) ? old : undefined
    // Read under a comment that is no longer open, say.
    if (part?.before !== undefined && part.before !== state) part = undefined
    if (state !== undefined && part?.after === undefined && left > 0) {
      const text = code.slice(start, end)
      const spans = new Spans()
      const after = readPart(text, lex, state, spans)
      part = { key: String(start), start, text, spans: spans.list, before: state, after }
      left -= text.length
    }
    part ??= { key: String(start), start, text: code.slice(start, end), spans: [] }
    parts.push(part)
    state = part.after
    start = end
  }
  return { parts, complete: state !== undefined }
}

const partEnd = (code: string, start: number): number => {
  let at = start
  for (let lines = 0; lines < PART_LINES && at - start < PART_LENGTH; lines++) {
    const found = code.indexOf("\n", at)
    if (found === -1) return code.length
    at = found + 1
  }
  return at
}

const readPart = (text: string, lex: LexLine, before: LexState, spans: Spans): LexState => {
  let state = before
  for (let at = 0; at < text.length; ) {
    const found = text.indexOf("\n", at)
    const end = found === -1 ? text.length : found
    if (end - at <= MAX_LINE) {
      const line = text.slice(at, end > at && text[end - 1] === "\r" ? end - 1 : end)
      spans.line(line, at)
      state = lex(line, state, spans)
    }
    at = end + 1
  }
  return state
}
