/**
 * What a message's text becomes when it is sent, after the Mac app
 * (`InlineUI/TextProcessing/ProcessEntities.swift`, `fromAttributedString`
 * with `parseMarkdown`, and `LinkDetector`): typed Markdown turns into
 * entities with its markers removed, and links and email addresses in plain
 * text get entities of their own.
 *
 * Order, as on the Mac: fenced code, `> ` quote lines, inline code, links `[text](url)`, bold
 * `**x**`, italic `_x_`, strikethrough `~~x~~`; then URLs and email
 * addresses. Code shields its contents from everything after it, and no
 * marker inside a mention or a link the composer already made is touched.
 *
 * Framework-free and pure. Offsets are UTF-16 code units, like `Entity`.
 */

import type { Entity } from "@inline/core-protocol"

export type OutgoingText = { text: string; entities: Entity[] }

/** Entities whose text no Markdown may change. */
const SHIELDS = new Set<Entity["type"]>(["code", "pre", "mention", "url", "textUrl", "email", "thread", "threadTitle", "math", "usernameMention", "groupMention"])

const end = (entity: Entity) => entity.offset + entity.length

const overlaps = (start: number, stop: number, entity: Entity) => start < end(entity) && entity.offset < stop

/** Where a position lands after `length` code units at `at` are removed. */
const shiftPosition = (position: number, at: number, length: number) =>
  position <= at ? position : position >= at + length ? position - length : at

const removeRange = (state: OutgoingText, at: number, length: number): OutgoingText => ({
  text: state.text.slice(0, at) + state.text.slice(at + length),
  entities: state.entities
    .map((entity) => {
      const start = shiftPosition(entity.offset, at, length)
      const stop = shiftPosition(end(entity), at, length)
      return { ...entity, offset: start, length: stop - start }
    })
    .filter((entity) => entity.length > 0),
})

type Rule = {
  /** Global, sticky-free pattern; group 1 is the visible text unless `visible` says otherwise. */
  readonly pattern: RegExp
  readonly open: (match: RegExpExecArray) => number
  readonly close: (match: RegExpExecArray) => number
  readonly entity: (match: RegExpExecArray) => Omit<Entity, "offset" | "length">
  /** May the match sit inside a style entity (bold inside a link text)? Shields always block. */
  readonly inside?: boolean
}

/** Apply one rule left to right until no unshielded match is left. */
const applyRule = (input: OutgoingText, rule: Rule): OutgoingText => {
  let state = input
  let from = 0
  for (let guard = 0; guard < 1_000; guard++) {
    rule.pattern.lastIndex = from
    const match = rule.pattern.exec(state.text)
    if (!match) break
    const start = match.index
    const stop = start + match[0].length
    const open = rule.open(match)
    const close = rule.close(match)
    // A shield (code, a mention, a link) may sit whole inside the visible
    // text ("**@mo** look"); it may not touch a marker or cross an edge.
    const blocked = state.entities.some(
      (entity) =>
        SHIELDS.has(entity.type) &&
        (overlaps(start, start + open, entity) ||
          overlaps(stop - close, stop, entity) ||
          (entity.offset < start && end(entity) > start) ||
          (entity.offset < stop && end(entity) > stop)),
    )
    if (blocked) {
      from = start + 1
      continue
    }
    const visible = match[0].length - open - close
    if (visible <= 0) {
      from = start + 1
      continue
    }
    // Close marker first, so the open marker's position still holds.
    state = removeRange(state, stop - close, close)
    state = removeRange(state, start, open)
    state = { text: state.text, entities: [...state.entities, { ...rule.entity(match), offset: start, length: visible }] }
    from = start + visible
  }
  return state
}

/** The opening fence and, when a newline follows it, the language name and that newline. */
const fence = (match: RegExpExecArray) => 3 + (match[1] !== undefined ? match[1].length + 1 : 0)

const RULES: readonly Rule[] = [
  // ```lang\ncode```; a language is read only when a newline follows it ("```npm i```" is all code)
  {
    pattern: /```(?:([A-Za-z0-9_+-]*)\n)?([\s\S]+?)```/g,
    open: fence,
    close: () => 3,
    entity: (match) => ({ type: "pre", ...(match[1] ? { language: match[1] } : {}) }),
  },
  { pattern: /`([^`\n]+)`/g, open: () => 1, close: () => 1, entity: () => ({ type: "code" }) },
  {
    // The address may hold brackets of its own, one level deep (`.../Swift_(language)`).
    pattern: /\[([^\]\n]+)\]\(((?:https?:\/\/|mailto:)(?:\([^\s()]*\)|[^\s)])+)\)/g,
    open: () => 1,
    close: (match) => (match[2]?.length ?? 0) + 3,
    entity: (match) => ({ type: "textUrl", url: match[2] ?? "" }),
  },
  // `[^*\n]` keeps a long line of unclosed markers linear.
  { pattern: /\*\*(?=[^\s*])([^*\n]+?)(?<=[^\s*])\*\*/g, open: () => 2, close: () => 2, entity: () => ({ type: "bold" }) },
  // Only at a word's edge: after a space, a bracket or a quote, never after `=` or `-` (`?v=_x_`, `1-_a_`).
  { pattern: /(?<![^\s(["'])_(?=[^\s_])([^_\n]+?)(?<=[^\s_])_(?![^\s.,;:!?)\]"'])/gu, open: () => 1, close: () => 1, entity: () => ({ type: "italic" }) },
  { pattern: /~~(?=\S)([^~\n]+?)(?<=\S)~~/g, open: () => 2, close: () => 2, entity: () => ({ type: "strikethrough" }) },
]

/**
 * Each run of whole lines starting with "> " (or exactly ">") becomes one
 * blockquote, its prefixes removed (Mac `extractBlockquoteFromMarkdown`). A
 * line inside a code block stays literal; a run of bare ">" lines has
 * nothing to quote and stays text.
 */
const extractBlockquotes = (input: OutgoingText): OutgoingText => {
  if (!input.text.includes(">")) return input
  const text = input.text
  const inCode = (position: number) =>
    input.entities.some((entity) => (entity.type === "pre" || entity.type === "code") && position >= entity.offset && position < end(entity))
  type Run = { start: number; end: number; prefixes: { at: number; length: number }[]; content: boolean }
  const runs: Run[] = []
  let run: Run | undefined
  const close = () => {
    if (run?.content) runs.push(run)
    run = undefined
  }
  let start = 0
  while (start <= text.length) {
    const newline = text.indexOf("\n", start)
    const stop = newline === -1 ? text.length : newline
    const line = text.slice(start, stop).replace(/\r$/, "")
    const prefix = inCode(start) ? 0 : line === ">" ? 1 : line.startsWith("> ") ? 2 : 0
    if (prefix > 0) {
      run ??= { start, end: stop, prefixes: [], content: false }
      run.prefixes.push({ at: start, length: prefix })
      run.end = start + line.length
      if (line.slice(prefix).trim().length > 0) run.content = true
    } else {
      close()
    }
    if (newline === -1) break
    start = newline + 1
  }
  close()
  if (runs.length === 0) return input
  // Remove prefixes from the last to the first so earlier positions hold,
  // then add each quote over its run's shifted range.
  let state = input
  const quotes: Entity[] = []
  for (const r of [...runs].reverse()) {
    let quoteEnd = r.end
    for (const p of [...r.prefixes].reverse()) {
      state = removeRange(state, p.at, p.length)
      quoteEnd -= p.length
      for (const q of quotes) q.offset -= p.length
    }
    quotes.push({ type: "blockquote", offset: r.start, length: quoteEnd - r.start })
  }
  return { text: state.text, entities: [...state.entities, ...quotes] }
}

/** Bare domains are linked only on these endings (the Mac keeps a whitelist too). */
const TLDS = "com|org|net|io|ai|chat|dev|app|co|me|so|xyz|gg|tv|fm|im|us|uk|de|fr|ca|edu|gov|info|biz|ly|to|page|site|link|cloud|tech|design|blog|shop|store|news|live|online"

const URL_PATTERN = new RegExp(
  `(?<![\\w@/.-])(?:(?:https?|ftp):\\/\\/[^\\s<>"'\\[\\]{}]+|(?:www\\.)?[A-Za-z0-9-]+(?:\\.[A-Za-z0-9-]+)*\\.(?:${TLDS})\\b(?:\\/[^\\s<>"'\\[\\]{}]*)?)`,
  "gi",
)
const EMAIL_PATTERN = /(?<![\w.+-])[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}(?![\w-])/g
/** Punctuation that ends a sentence, not a link. */
const TRAILING = /[.,;:!?)\]}'"*_~]/

/** `value` without the punctuation after it. A closing bracket goes only when the link did not open it (Mac `trimTrailingPunctuation`). */
const trimTrailing = (value: string): string => {
  let unopened = value.split(")").length - value.split("(").length
  let stop = value.length
  while (stop > 0 && TRAILING.test(value[stop - 1]!)) {
    if (value[stop - 1] === ")" && unopened-- <= 0) break
    stop--
  }
  return value.slice(0, stop)
}

/** Entities a link, an address or a command may sit inside: styles and quotes. */
const CONTAINERS = new Set<Entity["type"]>(["bold", "italic", "underline", "strikethrough", "highlight", "blockquote"])

const detect = (state: OutgoingText, pattern: RegExp, type: "url" | "email"): OutgoingText => {
  const found: Entity[] = []
  pattern.lastIndex = 0
  for (let match = pattern.exec(state.text); match; match = pattern.exec(state.text)) {
    const value = trimTrailing(match[0])
    const start = match.index
    const stop = start + value.length
    if (value.length === 0) continue
    // Inside a word (`a.b.com@x`) or under an entity that is not a style: leave it.
    const taken = [...state.entities, ...found].some((entity) => !CONTAINERS.has(entity.type) && overlaps(start, stop, entity))
    if (!taken) found.push({ type, offset: start, length: value.length })
  }
  return { text: state.text, entities: [...state.entities, ...found] }
}

/**
 * `/command` or `/command@bot` at the start or after whitespace, 1 to 32
 * identifier characters, not followed by `/` (a path): the Mac's
 * `botCommandRange`.
 */
const BOT_COMMAND = /(?<![^ \t\n\r])\/[A-Za-z0-9_]{1,32}(?:@[A-Za-z0-9_]+)?(?![A-Za-z0-9_/])/g

const detectBotCommands = (state: OutgoingText): OutgoingText => {
  const found: Entity[] = []
  BOT_COMMAND.lastIndex = 0
  for (let match = BOT_COMMAND.exec(state.text); match; match = BOT_COMMAND.exec(state.text)) {
    const start = match.index
    const stop = start + match[0].length
    if (state.entities.some((entity) => !CONTAINERS.has(entity.type) && overlaps(start, stop, entity))) continue
    found.push({ type: "botCommand", offset: start, length: match[0].length })
  }
  return { text: state.text, entities: [...state.entities, ...found] }
}

/**
 * The text and entities to send for what the composer holds. Text that is
 * all whitespace after the markers are removed is returned as it was, so a
 * message is never emptied by its formatting.
 */
export const prepareOutgoingText = (text: string, entities: readonly Entity[] = []): OutgoingText => {
  let state: OutgoingText = { text, entities: entities.map((entity) => ({ ...entity })) }
  // Code and Markdown links first; then plain links and addresses, so the
  // style markers after them never reach into a URL (`.../1-_aBcD_-x`).
  state = applyRule(state, RULES[0]!)
  // Quote lines after fenced code, so a "> " inside a fence stays code.
  state = extractBlockquotes(state)
  for (const rule of RULES.slice(1, 3)) state = applyRule(state, rule)
  state = detect(state, EMAIL_PATTERN, "email")
  state = detect(state, URL_PATTERN, "url")
  for (const rule of RULES.slice(3)) state = applyRule(state, rule)
  if (state.text.trim().length === 0) return { text, entities: [...entities] }
  state = detectBotCommands(state)
  state.entities.sort((a, b) => a.offset - b.offset || b.length - a.length)
  return state
}
