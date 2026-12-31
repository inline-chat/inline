/**
 * Syntax colors for code in messages: a small lexer per language, one line at
 * a time. What is open at the end of a line (a comment, a string over several
 * lines, a tag) is its state, so code can be read on from any line start:
 * while an answer streams, only its last lines are read again (`parts.ts`).
 *
 * It answers with spans over the text and never changes the text. It is not a
 * parser: wrong code, half a line or another language than it claims to be
 * gives fewer or odd colors, nothing else. Every rule either takes characters
 * or moves on by one, and one that looks ahead in vain looks no further than a
 * set distance or looks once a line, so the time is linear in the length.
 */

import type { CodeLanguage } from "./languages"

/**
 * The Mac's colors, of which its kinds of token share four. Names of
 * functions and properties, and operators, have the text's own.
 * - `accent`: keywords, numbers, constants.
 * - `type`: types and tags.
 * - `quiet`: strings and punctuation.
 */
export type CodeTone = "accent" | "type" | "quiet" | "comment"

export type CodeSpan = { readonly start: number; readonly end: number; readonly tone: CodeTone }

/** What is open at the end of a line, innermost last. Empty: nothing. */
export type LexState = string

/** Takes the spans of one line after the other. Neighbors of one tone, also with spaces between them, are one span. */
export class Spans {
  readonly list: CodeSpan[] = []
  #line = ""
  #offset = 0

  /** The line that is read next, and where it starts. */
  line(line: string, offset: number): void {
    this.#line = line
    this.#offset = offset
  }

  add(from: number, to: number, tone: CodeTone): void {
    if (to <= from) return
    const start = this.#offset + from
    const end = this.#offset + to
    const last = this.list.at(-1)
    if (last?.tone === tone && last.end >= this.#offset && this.#line.slice(last.end - this.#offset, from).trim() === "") {
      this.list[this.list.length - 1] = { start: last.start, end, tone }
    } else this.list.push({ start, end, tone })
  }
}

/** Reads one line, without its line break, from `state`, and says what is open at its end. */
export type LexLine = (text: string, state: LexState, spans: Spans) => LexState

/** Things open inside each other: deeper ones are not kept apart. */
const MAX_DEPTH = 64
const push = (state: LexState, frame: string): LexState => (state.length < MAX_DEPTH ? state + frame : state)
const pop = (state: LexState): LexState => state.slice(0, -1)

const words = (list: string): ReadonlySet<string> => new Set(list.split(" "))

/** The end of what the sticky pattern matches at `at`; `at` itself when nothing. */
const match = (pattern: RegExp, text: string, at: number): number => {
  pattern.lastIndex = at
  return pattern.test(text) ? pattern.lastIndex : at
}

const IDENTIFIER = /[\p{L}_$][\p{L}\p{M}\p{N}_$]*/uy
const NUMBER = /0[xXbBoO][\da-fA-F_]+\w*|\d[\d_]*(?:\.\d[\d_]*)?(?:[eE][+-]?\d+)?\w*/y
const SPACE = /[ \t]+/y
const isDigit = (code: number) => code >= 48 && code <= 57
const isSpace = (code: number) => code === 32 || code === 9 || code === 13

/** Past the `quote` that ends a string, or undefined when it is not on this line. `\` hides the character after it. */
const closed = (text: string, at: number, quote: string, escapes = true): number | undefined => {
  for (let index = at; index < text.length; index++) {
    if (escapes && text[index] === "\\") index++
    else if (text[index] === quote) return index + 1
  }
  return undefined
}
/** The same for a string that cannot go on on the next line. */
const stringEnd = (text: string, at: number, quote: string, escapes?: boolean): number => closed(text, at, quote, escapes) ?? text.length

// ---------------------------------------------------------------------------
// Languages of braces and names: Swift, TypeScript, Go, Rust, Python, JSON

type Names = {
  readonly keywords: ReadonlySet<string>
  /** Keywords that are names elsewhere: only before another word, a string or `{`. */
  readonly sometimes?: ReadonlySet<string>
  /** A word before `:` is a label (Swift's `move(for: x)`), save `default:`. */
  readonly labels?: boolean
  readonly constants: ReadonlySet<string>
  readonly types: ReadonlySet<string>
  /** `#` starts a comment, not `//`. */
  readonly hashComments?: boolean
  /** Block comments inside each other. */
  readonly nested?: boolean
  /** Characters that quote a string on one line. */
  readonly quotes: string
  /** `"""`, and in Python `'''`. */
  readonly triple?: string
  /** A string over several lines: JavaScript's template, Go's raw string. */
  readonly backtick?: "template" | "raw"
  /** What starts code inside a string, before its bracket. */
  readonly interpolation?: "\\(" | "${"
  /** `#"…"#` (Swift) and `r#"…"#` (Rust). */
  readonly hashStrings?: "swift" | "rust"
  /** A capital letter names a type only where nothing is called or read off: Go's `fmt.Println`, Swift's `Text("")`. */
  readonly calledCapitals?: boolean
  readonly regex?: boolean
  readonly jsx?: boolean
}

/**
 * Frames of `names`: `/` a block comment, `"` and `'` a triple string,
 * a backtick, `0`-`9` a string closed by that many `#`, `{` and `(` code in a string or in
 * JSX, `<` a tag, `c` a closing tag, `x` what is between tags.
 */
const names = (language: Names): LexLine => {
  const { keywords, constants, types, quotes, triple = "", interpolation } = language
  const regexEnd = (text: string, at: number): number => {
    let inClass = false
    for (let index = at + 1; index < text.length; index++) {
      const char = text[index]
      if (char === "\\") index++
      else if (char === "[") inClass = true
      else if (char === "]") inClass = false
      else if (char === "/" && !inClass) return match(/[a-z]*/y, text, index + 1)
    }
    return at
  }
  // Not `<T>(`, which starts a function's type.
  const tag = /<(?![A-Z]\d?>\()(?:>|[A-Za-z][\w.:-]*(?=[\s/>]|$)(?!\s+extends\b))/my

  return (text, start, spans) => {
    const to = text.length
    let state = start
    let at = 0
    /** The last thing was a value: a `/` or `<` after it is an operator. */
    let value = false
    let dot = false
    let triedRegex = false
    while (at < to) {
      const frame = state.at(-1) ?? ""

      if (frame === "/") {
        let index = at
        while (index < to && state.endsWith("/")) {
          if (text[index] === "*" && text[index + 1] === "/") {
            state = pop(state)
            index += 2
          } else if (language.nested && text[index] === "/" && text[index + 1] === "*") {
            state = push(state, "/")
            index += 2
          } else index++
        }
        spans.add(at, index, "comment")
        at = index
        continue
      }

      if (frame === "`" || frame === '"' || frame === "'" || isDigit(frame.charCodeAt(0))) {
        const end = frame === "`" ? "`" : frame === '"' || frame === "'" ? frame.repeat(3) : `"${"#".repeat(Number(frame))}`
        const plain = isDigit(frame.charCodeAt(0)) || (frame === "`" && language.backtick === "raw")
        let index = at
        let next = state
        while (index < to) {
          if (text.startsWith(end, index)) {
            index += end.length
            next = pop(state)
            break
          }
          if (!plain && interpolation && text.startsWith(interpolation, index)) {
            index += 2
            next = push(state, interpolation[1]!)
            break
          }
          index += !plain && text[index] === "\\" ? 2 : 1
        }
        spans.add(at, Math.min(index, to), "quiet")
        at = index
        value = next.length < state.length
        state = next
        continue
      }

      const char = text[at]!
      const code = text.charCodeAt(at)

      if (frame === "x") {
        const markup = nextOf(text, "<{", at)
        if (markup > at) {
          at = markup
          continue
        }
        if (char === "{") {
          state = push(state, "{")
          value = false
        } else if (text[at + 1] === "/") {
          state = push(pop(state), "c")
          at++
          spans.add(at - 1, at, "quiet")
        } else if (match(tag, text, at) > at) {
          state = push(state, "<")
        }
        spans.add(at, at + 1, "quiet")
        at++
        if (state.endsWith("<") || state.endsWith("c")) at = tagName(text, at, spans)
        // `<>` has no attributes.
        if (state.endsWith("<") && text[at] === ">" && text[at - 1] === "<") {
          state = push(pop(state), "x")
          spans.add(at, ++at, "quiet")
        }
        continue
      }

      if (frame === "<" || frame === "c") {
        if (char === ">" || (char === "/" && text[at + 1] === ">")) {
          const end = at + (char === ">" ? 1 : 2)
          spans.add(at, end, "quiet")
          state = char === ">" && frame === "<" ? push(pop(state), "x") : pop(state)
          value = true
          at = end
        } else if (char === "{") {
          spans.add(at, ++at, "quiet")
          state = push(state, "{")
          value = false
        } else if (char === '"' || char === "'") {
          const end = stringEnd(text, at + 1, char, false)
          spans.add(at, end, "quiet")
          at = end
        } else at++
        continue
      }

      if (isSpace(code)) {
        at = Math.max(at + 1, match(SPACE, text, at))
        continue
      }
      if (language.hashComments ? char === "#" : char === "/" && text[at + 1] === "/") {
        spans.add(at, to, "comment")
        return state
      }
      if (!language.hashComments && char === "/" && text[at + 1] === "*") {
        state = push(state, "/")
        // A state that is full has no room for it: to the end of the line only.
        if (!state.endsWith("/")) {
          spans.add(at, to, "comment")
          return state
        }
        spans.add(at, at + 2, "comment")
        at += 2
        continue
      }
      if (language.regex && char === "/" && !value && !triedRegex) {
        const end = regexEnd(text, at)
        if (end > at + 2) {
          spans.add(at, end, "quiet")
          at = end
          value = true
          continue
        }
        triedRegex = true
      }
      if (language.jsx && char === "<" && !value && match(tag, text, at) > at && state.length < MAX_DEPTH) {
        spans.add(at, ++at, "quiet")
        if (text[at] === ">") {
          spans.add(at, ++at, "quiet")
          state = push(state, "x")
        } else {
          at = tagName(text, at, spans)
          state = push(state, "<")
        }
        continue
      }
      if (language.hashStrings && (char === "#" || char === "r" || char === "b")) {
        const opened = match(language.hashStrings === "swift" ? /#{1,9}"/y : /b?r#{0,9}"/y, text, at)
        if (opened > at && text[opened - 1] === '"') {
          const hashes = opened - 1 - text.indexOf(language.hashStrings === "swift" ? "#" : "r", at) - (language.hashStrings === "swift" ? 0 : 1)
          spans.add(at, opened, "quiet")
          state = push(state, String(hashes))
          at = opened
          continue
        }
      }
      if (triple.includes(char) && text.startsWith(char.repeat(3), at) && state.length < MAX_DEPTH) {
        spans.add(at, at + 3, "quiet")
        state = push(state, char)
        at += 3
        continue
      }
      if (char === "`" && language.backtick && state.length < MAX_DEPTH) {
        spans.add(at, ++at, "quiet")
        state = push(state, "`")
        continue
      }
      if (quotes.includes(char)) {
        // A lifetime in Rust, `'a`, not a character.
        if (language.hashStrings === "rust" && char === "'" && text[at + 1] !== "\\" && text[at + 2] !== "'") {
          at = Math.max(at + 1, match(IDENTIFIER, text, at + 1))
          continue
        }
        const end = quoted(text, at, char, spans)
        at = end
        value = true
        dot = false
        continue
      }
      if (isDigit(code)) {
        const end = Math.max(at + 1, match(NUMBER, text, at))
        spans.add(at, end, "accent")
        at = end
        value = true
        continue
      }
      const end = match(IDENTIFIER, text, at)
      if (end > at) {
        const word = text.slice(at, end)
        // Python's r"", b"", f"".
        if (language.hashComments && end - at <= 2 && /^[rbuf]+$/i.test(word) && (text[end] === '"' || text[end] === "'")) {
          spans.add(at, end, "quiet")
          at = end
          continue
        }
        const tone = dot ? undefined : toneOf(word, text, end)
        if (tone) spans.add(at, end, tone)
        value = dot || !keywords.has(word) || word === "this" || word === "self" || word === "super"
        dot = false
        at = end
        continue
      }
      if ("()[]{};,.:".includes(char)) {
        spans.add(at, at + 1, "quiet")
        if (state !== "" && (char === "{" || char === "(")) {
          // Only the kind of bracket that ends the code in a string counts.
          if (frame === char) state = push(state, char)
        } else if ((char === "}" && frame === "{") || (char === ")" && frame === "(")) {
          state = pop(state)
          at++
          value = true
          continue
        }
      }
      dot = char === "."
      value = char === ")" || char === "]" || char === "}"
      at++
    }
    return state
  }

  function toneOf(word: string, text: string, end: number): CodeTone | undefined {
    if (keywords.has(word)) return language.labels && text[end] === ":" && word !== "default" ? undefined : "accent"
    if (constants.has(word)) return "accent"
    if (language.sometimes?.has(word)) return match(/[ \t]{1,8}[\p{L}_$"'{*[]/uy, text, end) > end ? "accent" : undefined
    if (types.has(word)) return "type"
    const first = word[0]!
    if (first < "A" || first > "Z") return undefined
    if (word.length > 1 && /^[A-Z][A-Z\d_]+$/.test(word)) return "accent"
    return language.calledCapitals && text[end] === "(" ? undefined : "type"
  }

  /** A string on one line; the code in it is left in the text's color. */
  function quoted(text: string, at: number, quote: string, spans: Spans): number {
    const inside = quote === '"' && interpolation === "\\(" ? interpolation : undefined
    if (!inside) {
      const end = stringEnd(text, at + 1, quote)
      spans.add(at, end, "quiet")
      return end
    }
    const to = text.length
    let from = at
    let index = at + 1
    while (index < to) {
      if (text.startsWith(inside, index)) {
        spans.add(from, index + 2, "quiet")
        let depth = 1
        index += 2
        while (index < to && depth > 0) {
          if (text[index] === "(") depth++
          else if (text[index] === ")") depth--
          index++
        }
        from = depth === 0 ? index - 1 : index
      } else if (text[index] === "\\") index += 2
      else if (text[index++] === quote) break
    }
    index = Math.min(index, to)
    spans.add(from, index, "quiet")
    return index
  }
}

/** Where one of `chars` is next, or the line's end. */
const nextOf = (text: string, chars: string, at: number): number => {
  let index = at
  while (index < text.length && !chars.includes(text[index]!)) index++
  return index
}

const TAG_NAME = /[A-Za-z][\w.:-]*/y
const tagName = (text: string, at: number, spans: Spans): number => {
  const end = match(TAG_NAME, text, at)
  spans.add(at, end, "type")
  return end
}

const scriptKeywords =
  "as async await break case catch class const continue debugger default delete do else export extends finally for function if import in instanceof let new return static switch throw try typeof var void while with yield"
const typeKeywords =
  "abstract declare enum implements infer interface keyof private protected public readonly satisfies"
const scriptConstants = words("true false null undefined NaN Infinity")

const script = (extra: Partial<Names> & { typed: boolean }): LexLine =>
  names({
    keywords: words(extra.typed ? `${scriptKeywords} ${typeKeywords}` : scriptKeywords),
    sometimes: words(extra.typed ? "from get of set accessor asserts global is module namespace out override type unique using" : "from get of set"),
    constants: scriptConstants,
    types: words(extra.typed ? "string number boolean any unknown never object symbol bigint" : ""),
    quotes: "\"'",
    backtick: "template",
    interpolation: "${",
    regex: true,
    jsx: extra.jsx ?? false,
  })

// ---------------------------------------------------------------------------
// Shell

const shellKeywords = words(
  "if then else elif fi case esac for do done while until select function export declare typeset readonly local unset unsetenv",
)

/**
 * What waits for a here-document (`cat <<EOF`) is in front in the state, a
 * line each (`<` its word, `-` when it may be indented), and its lines come
 * before anything else. Then frames: a quote or `(` for `$(…)` in one.
 */
const shell: LexLine = (text, start, spans) => {
  const to = text.length
  let state = start
  if (state.startsWith("<")) {
    const first = state.indexOf("\n")
    const word = state.slice(2, first)
    spans.add(0, to, "quiet")
    return (state[1] === "-" ? text.trimStart() : text) === word ? state.slice(first + 1) : state
  }
  let documents = ""
  let waiting = 0
  let at = 0
  /** A word starts here: `#` is a comment, `-` an option. */
  let fresh = true
  /** A command starts here, where a keyword is one. */
  let command = true
  /** `for x in`, `case x in`. */
  let takesIn = false
  while (at < to) {
    const frame = state.at(-1) ?? ""
    const char = text[at]!
    if (frame === "'" || frame === '"') {
      let index = at
      let next = state
      while (index < to) {
        if (text[index] === frame) {
          index++
          next = pop(state)
          break
        }
        if (frame === '"' && text[index] === "$" && text[index + 1] === "(") {
          index += 2
          next = push(state, "(")
          break
        }
        index += frame === '"' && text[index] === "\\" ? 2 : 1
      }
      index = Math.min(index, to)
      spans.add(at, index, "quiet")
      at = index
      state = next
      fresh = command = state.endsWith("(")
      continue
    }
    if (isSpace(text.charCodeAt(at))) {
      at++
      fresh = true
      continue
    }
    if (char === "#" && fresh) {
      spans.add(at, to, "comment")
      break
    }
    if (char === "\\") {
      at += 2
      fresh = false
      continue
    }
    if (char === "'" || char === '"') {
      if (state.length < MAX_DEPTH) state = push(state, char)
      spans.add(at, ++at, "quiet")
      fresh = false
      continue
    }
    if (text.startsWith("<<<", at)) {
      at += 3
      fresh = false
      continue
    }
    if (char === "<" && text[at + 1] === "<") {
      const opened = match(/<<-?[ \t]*(?:"[^"\n]{1,64}"|'[^'\n]{1,64}'|\\?[A-Za-z_][\w.-]{0,63})/y, text, at)
      if (opened > at) {
        const written = text.slice(at + 2, opened)
        const indented = written.startsWith("-")
        if (waiting++ < 4) documents += `<${indented ? "-" : " "}${written.replace(/^-?[ \t]*/, "").replace(/["'\\]/g, "")}\n`
        at = opened
        fresh = false
        continue
      }
    }
    if (char === "-" && fresh) {
      const end = match(/--?[A-Za-z\d][\w-]*/y, text, at)
      if (end > at) {
        spans.add(at, end, "accent")
        at = end
        fresh = false
        continue
      }
    }
    if (char === "$") {
      at = Math.max(at + 1, match(/\$(?:\w+|\{[^}\n]{0,200}\}|[@#?*!$-])/y, text, at))
      fresh = false
      continue
    }
    const end = match(/[A-Za-z_][\w.+/:@-]*/y, text, at)
    if (end > at) {
      const word = text.slice(at, end)
      const keyword = fresh && (command ? shellKeywords.has(word) : takesIn && word === "in")
      if (keyword) {
        spans.add(at, end, "accent")
        takesIn = word === "for" || word === "case" || word === "select"
      }
      command = keyword && /^(?:if|then|else|elif|do|while|until)$/.test(word)
      at = end
      fresh = false
      continue
    }
    if (char === "(" && frame === "(") state = push(state, "(")
    else if (char === ")" && frame === "(") {
      state = pop(state)
      spans.add(at, ++at, "quiet")
      continue
    }
    if ("()[]{};".includes(char)) spans.add(at, at + 1, "quiet")
    if ("();|&`{".includes(char)) fresh = command = true
    else fresh = false
    at++
  }
  return documents + state
}

// ---------------------------------------------------------------------------
// HTML

/** States: `!` a comment, `<` a tag, `"` and `'` a value in one; `s` and `t` a script's or style's own text (after its tag). */
const html: LexLine = (text, start, spans) => {
  const to = text.length
  let state = start
  let at = 0
  while (at < to) {
    const frame = state.at(-1) ?? ""
    if (frame === "!") {
      const close = text.indexOf("-->", at)
      const end = close === -1 ? to : close + 3
      spans.add(at, end, "comment")
      if (close !== -1) state = pop(state)
      at = end
      continue
    }
    if (frame === '"' || frame === "'") {
      const end = closed(text, at, frame, false)
      spans.add(at, end ?? to, "quiet")
      if (end !== undefined) state = pop(state)
      at = end ?? to
      continue
    }
    const char = text[at]!
    if (frame === "<") {
      if (char === '"' || char === "'") {
        state = push(state, char)
        spans.add(at, ++at, "quiet")
      } else if (char === ">" || (char === "/" && text[at + 1] === ">")) {
        const end = at + (char === ">" ? 1 : 2)
        spans.add(at, end, "quiet")
        state = pop(state)
        at = end
      } else at++
      continue
    }
    if (frame === "s" || frame === "t") {
      const close = text.slice(at).search(frame === "s" ? /<\/script\b/i : /<\/style\b/i)
      if (close === -1) return state
      state = pop(state)
      at += close
      continue
    }
    const open = text.indexOf("<", at)
    if (open === -1) return state
    at = open
    if (text.startsWith("<!--", at)) {
      state = push(state, "!")
      continue
    }
    const bracket = match(/<[/!]?(?=[A-Za-z])/y, text, at)
    if (bracket === at) {
      at++
      continue
    }
    spans.add(at, bracket, "quiet")
    const end = match(TAG_NAME, text, bracket)
    const name = text.slice(bracket, end).toLowerCase()
    spans.add(bracket, end, text[bracket - 1] === "!" ? "accent" : "type")
    if (text[bracket - 1] === "<") {
      if (name === "script") state = push(state, "s")
      else if (name === "style") state = push(state, "t")
    }
    state = push(state, "<")
    at = end
  }
  return state
}

// ---------------------------------------------------------------------------
// CSS and SCSS

/** States: `/` a comment, `{` a rule's declarations, `@` a block of rules (`@media`), and in front `~` while an at-rule waits for its block. */
const css: LexLine = (text, start, spans) => {
  const to = text.length
  let state = start
  let at = 0
  while (at < to) {
    const char = text[at]!
    if (state.endsWith("/")) {
      const close = text.indexOf("*/", at)
      const end = close === -1 ? to : close + 2
      spans.add(at, end, "comment")
      if (close !== -1) state = pop(state)
      at = end
      continue
    }
    if (char === "/" && text[at + 1] === "*" && state.length < MAX_DEPTH) {
      spans.add(at, at + 2, "comment")
      state = push(state, "/")
      at += 2
      continue
    }
    // SCSS. Not the `//` of an address.
    if (char === "/" && text[at + 1] === "/" && text[at - 1] !== ":" && text[at - 1] !== "(") {
      spans.add(at, to, "comment")
      return state
    }
    if (char === '"' || char === "'") {
      const end = stringEnd(text, at + 1, char)
      spans.add(at, end, "quiet")
      at = end
      continue
    }
    if (char === "@") {
      const end = Math.max(at + 1, match(/@[\w-]+/y, text, at))
      spans.add(at, end, "accent")
      if (/^@(?:-\w+-)?(?:media|supports|layer|container|keyframes|scope)$/.test(text.slice(at, end)) && !state.startsWith("~")) state = `~${state}`
      at = end
      continue
    }
    const declares = state.endsWith("{")
    if (char === "#") {
      const end = Math.max(at + 1, match(/#[\w-]+/y, text, at))
      if (declares) spans.add(at, end, "quiet")
      at = end
      continue
    }
    if (isDigit(text.charCodeAt(at))) {
      const end = match(/\d+(?:\.\d+)?/y, text, at)
      spans.add(at, end, "accent")
      const unit = match(/%|[a-zA-Z]+/y, text, end)
      spans.add(end, unit, "type")
      at = unit
      continue
    }
    if (char === "!") {
      const end = match(/![a-z]+/y, text, at)
      spans.add(at, end, "accent")
      at = Math.max(at + 1, end)
      continue
    }
    const end = match(/[.$&-]{0,3}[A-Za-z_][\w-]*/y, text, at)
    if (end > at) {
      // A tag's name in a selector; classes, properties and values have the text's color.
      if (!declares && !state.startsWith("~") && /[A-Za-z]/.test(char) && text[at - 1] !== ":") spans.add(at, end, "type")
      at = end
      continue
    }
    if (char === "{") {
      const rules = state.startsWith("~")
      state = push(rules ? state.slice(1) : state, rules ? "@" : "{")
    } else if (char === "}") state = pop(state)
    else if (char === ";" && state.startsWith("~")) state = state.slice(1)
    if ("(){}[];:,.".includes(char)) spans.add(at, at + 1, "quiet")
    at++
  }
  return state
}

// ---------------------------------------------------------------------------
// YAML

/** States: a quote that is open, or `|` and how far the block text's own line is indented. */
const yaml: LexLine = (text, start, spans) => {
  const to = text.length
  let state = start
  let at = match(SPACE, text, 0)
  if (state.startsWith("|")) {
    // Its lines are the ones further in, and empty ones.
    if (at === to || at > Number(state.slice(1))) {
      spans.add(at, to, "quiet")
      return state
    }
    state = ""
  }
  if (state === "" && at === 0 && (text.startsWith("---", at) || text.startsWith("...", at))) {
    spans.add(0, 3, "quiet")
    at = 3
  }
  /** Of the key the line's value belongs to, which can be behind a list's `-`. */
  let indent = at
  /** A value may start here. */
  let fresh = true
  while (at < to) {
    if (state !== "") {
      const end = closed(text, at, state, state === '"')
      spans.add(at, end ?? to, "quiet")
      if (end === undefined) return state
      state = ""
      at = end
      fresh = false
      continue
    }
    const char = text[at]!
    if (isSpace(text.charCodeAt(at))) {
      at++
      continue
    }
    if (char === "#" && (at === 0 || isSpace(text.charCodeAt(at - 1)))) {
      spans.add(at, to, "comment")
      return state
    }
    if (!fresh) {
      if ("[]{},:".includes(char)) {
        spans.add(at, at + 1, "quiet")
        fresh = true
      }
      at++
      continue
    }
    if ((char === "-" || char === "?" || char === ":") && (at + 1 === to || isSpace(text.charCodeAt(at + 1)))) {
      spans.add(at, ++at, "quiet")
      continue
    }
    if ("[]{},".includes(char)) {
      spans.add(at, ++at, "quiet")
      continue
    }
    if (char === '"' || char === "'") {
      state = char
      spans.add(at, ++at, "quiet")
      continue
    }
    if (char === "|" || char === ">") {
      const end = match(/[|>][+\d-]*[ \t]*(?:#[^\n]*)?$/my, text, at)
      if (end > at) {
        spans.add(at, at + 1, "quiet")
        return `|${indent}`
      }
    }
    if (char === "&" || char === "*" || char === "!") {
      const end = Math.max(at + 1, match(/[&*!][^\s,[\]{}]*/y, text, at))
      spans.add(at, end, "type")
      at = end
      continue
    }
    // A key has the text's color, a value a string's, unless it says something else.
    const end = scalarEnd(text, at)
    if (text[end] === ":") {
      indent = at
      at = end
      spans.add(at, ++at, "quiet")
      continue
    }
    const word = text.slice(at, end).trimEnd()
    spans.add(at, at + word.length, /^(?:true|false|null|yes|no|on|off|~|[-+]?(?:\d[\d_]*(?:\.\d*)?(?:[eE][-+]?\d+)?|0x[\da-f]+|\.inf|\.nan))$/i.test(word) ? "accent" : "quiet")
    at = Math.max(at + 1, end)
    fresh = false
  }
  return state
}

/** Where a word without quotes ends: before `: `, ` #`, or a bracket or comma. */
const scalarEnd = (text: string, at: number): number => {
  const to = text.length
  for (let index = at; index < to; index++) {
    const char = text[index]!
    if (char === ":" && (index + 1 === to || isSpace(text.charCodeAt(index + 1)))) return index
    if (char === "#" && index > at && isSpace(text.charCodeAt(index - 1))) return index
    if ("[]{},".includes(char)) return index
  }
  return to
}

// ---------------------------------------------------------------------------

export const lexers: Readonly<Record<CodeLanguage, LexLine>> = {
  swift: names({
    keywords: words(
      "as associatedtype async await break case catch class continue convenience default defer deinit didSet do else enum extension fallthrough fileprivate final for func guard if import in indirect init inout internal is lazy let mutating nonisolated nonmutating override private protocol public repeat required rethrows return self static struct subscript super switch throw throws try typealias unowned var weak where while willSet",
    ),
    sometimes: words("actor any borrowing consuming dynamic each get infix isolated macro open operator optional package postfix precedencegroup prefix sending set some"),
    labels: true,
    constants: words("true false nil"),
    types: words("Self"),
    nested: true,
    quotes: '"',
    triple: '"',
    interpolation: "\\(",
    hashStrings: "swift",
    calledCapitals: true,
  }),
  ts: script({ typed: true }),
  tsx: script({ typed: true, jsx: true }),
  js: script({ typed: false, jsx: true }),
  python: names({
    keywords: words(
      "and as assert async await break class continue def del elif else except exec finally for from global if import in is lambda nonlocal not or pass raise return try while with yield",
    ),
    sometimes: words("case match type"),
    constants: words("True False None NotImplemented Ellipsis"),
    types: words(""),
    hashComments: true,
    quotes: "\"'",
    triple: "\"'",
  }),
  bash: shell,
  html,
  css,
  json: names({ keywords: words(""), constants: words("true false null"), types: words(""), quotes: '"' }),
  yaml,
  go: names({
    keywords: words(
      "break case chan const continue default defer else fallthrough for func go goto if import interface map package range return select struct switch type var",
    ),
    constants: words("true false nil iota"),
    types: words(
      "any bool byte comparable complex64 complex128 error float32 float64 int int8 int16 int32 int64 rune string uint uint8 uint16 uint32 uint64 uintptr",
    ),
    quotes: "\"'",
    backtick: "raw",
    calledCapitals: true,
  }),
  rust: names({
    keywords: words(
      "as async await break const continue crate default dyn else enum extern fn for if impl in let loop macro_rules match mod move mut pub ref return self static struct super trait type unsafe use where while yield",
    ),
    constants: words("true false"),
    types: words("Self bool char f32 f64 i8 i16 i32 i64 i128 isize str u8 u16 u32 u64 u128 usize"),
    nested: true,
    quotes: "\"'",
    hashStrings: "rust",
  }),
}
