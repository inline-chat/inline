// `lint` / `codemod`: find user-facing string literals that never reach a catalog.
//
// SwiftUI's Text("…"), Button("…"), String(localized:) and other LocalizedStringKey or
// LocalizedStringResource parameters are extracted by the compiler. AppKit/UIKit and our own helpers
// take plain `String`, so `NSMenuItem(title: "Copy")` or `ToastCenter.shared.showError("…")` stays English.
// This scanner finds literals in those positions and wraps them in `String(localized: …)`.
//
// It is a heuristic over source text, not a type checker:
// - literals the compiler already extracts (locations cached by `extract`) are skipped;
// - only prose is considered (letters and a space or a capital), never identifiers, symbols or URLs;
// - developer-only folders are skipped (config.DEV_ONLY_PATHS).
// Review the diff and build after `codemod`; a sink that turns out to need a non-String type fails to compile.

import { readdir } from "node:fs/promises"
import path from "node:path"
import { APPLE_ROOT, CACHE_DIR, CONDITIONAL_SOURCES, DEV_ONLY_PATHS, REPO_ROOT } from "./config.ts"

export const DEFAULT_ROOTS = [
  "InlineIOS",
  "InlineMac",
  "InlineShareExtension",
  "InlineWidgetExtension",
  "InlineKit/Sources/InlineKit",
  "InlineKit/Sources/RealtimeV2",
  "InlineKit/Sources/InlineWidgetUI",
  "InlineKit/Sources/InlineDotVoice",
  "InlineUI/Sources/InlineUI",
  "InlineUI/Sources/Invite",
  "InlineUI/Sources/Translation",
  "InlineMacUI/Sources/InlineMacUI",
  "InlineIOSUI/Sources/InlineIOSUI",
  "InlineIOSUI/Sources/InlineAppIntents",
  "InlineIOSUI/Sources/InlineSiriEntities",
  "InlineIOSUI/Sources/Onborading",
  "MemojiKit/Sources/MemojiPickerUI",
]

type Literal = { start: number; end: number; text: string; simple: boolean }

/** Literals and a copy of the source with literals and comments blanked out, so code can be scanned safely. */
export function scan(source: string): { literals: Literal[]; code: string } {
  const literals: Literal[] = []
  const code = source.split("")
  const blank = (from: number, to: number) => {
    for (let i = from; i < to; i++) if (code[i] !== "\n") code[i] = " "
  }
  let i = 0
  const n = source.length

  // Reads a string literal starting at `start` (at the opening quote run). Returns its end.
  const readString = (start: number): { end: number; simple: boolean } => {
    let hashes = 0
    let p = start
    while (source[p] === "#") {
      hashes++
      p++
    }
    const multiline = source.startsWith('"""', p)
    const quote = multiline ? '"""' : '"'
    p += quote.length
    const closing = quote + "#".repeat(hashes)
    const escape = "\\" + "#".repeat(hashes)
    while (p < n) {
      if (source.startsWith(closing, p)) return { end: p + closing.length, simple: hashes === 0 && !multiline }
      if (source.startsWith(escape + "(", p)) {
        // interpolation: skip a balanced expression, which may hold nested strings
        p += escape.length + 1
        let depth = 1
        while (p < n && depth > 0) {
          const c = source[p]
          if (c === '"' || (c === "#" && /^#+"/.test(source.slice(p, p + 8)))) {
            p = readString(p).end
            continue
          }
          if (c === "(") depth++
          else if (c === ")") depth--
          p++
        }
        continue
      }
      if (source.startsWith(escape, p)) {
        p += escape.length + 1
        continue
      }
      if (!multiline && source[p] === "\n") return { end: p, simple: false }
      p++
    }
    return { end: n, simple: false }
  }

  while (i < n) {
    const c = source[i]
    if (c === "/" && source[i + 1] === "/") {
      const end = source.indexOf("\n", i)
      const stop = end < 0 ? n : end
      blank(i, stop)
      i = stop
      continue
    }
    if (c === "/" && source[i + 1] === "*") {
      let depth = 1
      let p = i + 2
      while (p < n && depth > 0) {
        if (source.startsWith("/*", p)) {
          depth++
          p += 2
        } else if (source.startsWith("*/", p)) {
          depth--
          p += 2
        } else p++
      }
      blank(i, p)
      i = p
      continue
    }
    if (c === '"' || (c === "#" && /^#+"/.test(source.slice(i, i + 8)) && !/[\w)]/.test(source[i - 1] ?? ""))) {
      const { end, simple } = readString(i)
      literals.push({ start: i, end, text: source.slice(i, end), simple })
      blank(i, end)
      i = end
      continue
    }
    i++
  }
  return { literals, code: code.join("") }
}

const ASSIGNMENT_SINKS = new Set([
  "stringValue",
  "title",
  "text",
  "placeholderString",
  "placeholder",
  "toolTip",
  "accessibilityLabel",
  "accessibilityHint",
  "accessibilityValue",
  "messageText",
  "informativeText",
  "prompt",
  "label",
  "paletteLabel",
  "headerText",
  "footerText",
  "subtitle",
  "secondaryText",
  "attributedTitle",
])

const CALL_SINKS: Record<string, string[] | "first"> = {
  NSMenuItem: ["title"],
  UIAction: ["title", "subtitle", "discoverabilityTitle"],
  UICommand: ["title", "discoverabilityTitle"],
  UIKeyCommand: ["title", "discoverabilityTitle"],
  UIAlertAction: ["title"],
  UIAlertController: ["title", "message"],
  UIMenu: ["title"],
  UIBarButtonItem: ["title"],
  UIContextualAction: ["title"],
  NSButton: ["title"],
  NSTextField: ["labelWithString", "wrappingLabelWithString"],
  addButton: ["withTitle"],
  setAccessibilityLabel: "first",
  setAccessibilityHelp: "first",
  setAccessibilityTitle: "first",
  showSuccess: "first",
  showError: "first",
  showInfo: "first",
  showWarning: "first",
  showToast: "first",
  insertItem: ["withTitle"],
  addItem: ["withTitle"],
  setTitle: "first",
}

const LABEL_SINKS = new Set([
  "title",
  "subtitle",
  "message",
  "label",
  "placeholder",
  "detail",
  "footer",
  "header",
  "prompt",
  "buttonTitle",
  "actionTitle",
  "confirmTitle",
  "cancelTitle",
  "confirmationTitle",
  "emptyTitle",
  "emptyMessage",
  "emptyDescription",
  "help",
  "hint",
  "caption",
  "informativeText",
  "messageText",
  "accessibilityLabel",
  "accessibilityHint",
  "explanation",
  "reason",
  "summary",
  "description",
  "body",
  "headline",
  "heading",
  "statusText",
  "tooltip",
  "toolTip",
  "primaryTitle",
  "secondaryTitle",
  "destructiveTitle",
])

/** Labels where a single lowercase word is still UI text ("bio" above a profile field). */
const WORD_LABELS = new Set(["label", "title", "header", "caption", "placeholder"])

const UI_COMPONENT = /(Card|Tile|Row|Section|Header|Footer|Label|Button|Badge|Pill|Chip|Banner|Toast|Tip|Item|Cell|Title|Empty|Placeholder|Hint|Sheet|Menu|Field|Callout|Notice)$/

const NON_UI_CALLEE =
  /(^|\.)(DisplayRepresentation|TypeDisplayRepresentation|IntentDescription|log|Log|logger|Logger|print|debugPrint|fatalError|precondition|preconditionFailure|assert|assertionFailure|NSLog|os_log|signpost|SentrySDK|addBreadcrumb|capture|track|Analytics|NSPredicate|URL|URLComponents|URLQueryItem|UserDefaults|Name|Selector|NSUserInterfaceItemIdentifier|Identifier|Image|NSImage|UIImage|SFSymbol|Color|NSColor|UIColor|Font|NSFont|UIFont|Keychain|NSError|DispatchQueue|Notification|NotificationCenter|post|setValue|value|object|decode|encode|key|Key|CodingKeys|run|Process|exec|NSAppleScript|String|LocalizedStringKey|LocalizedStringResource|NSLocalizedString)$/

/** SwiftUI takes a literal as LocalizedStringKey, so the compiler extracts it. A literal here that was NOT
 * extracted went through the String overload (a ternary with a String variable, say) and shows unlocalized. */
export const SWIFTUI_LOCALIZING =
  /(^|\.)(Text|Button|Label|Toggle|Section|Picker|TextField|SecureField|Menu|LabeledContent|navigationTitle|help|alert|confirmationDialog|Link|Tab|ContentUnavailableView|ProgressView|Stepper|Slider|DatePicker|ColorPicker|ShareLink|GroupBox|DisclosureGroup|NavigationLink|accessibilityLabel|accessibilityHint|accessibilityValue)$/

const UI_DECL = /^(title|subtitle|label|message|text|caption|placeholder|summary|detail|details|hint|prompt|heading|header|footer|status|statusText|reason|explanation|help|helpText|tooltip|toolTip|errorDescription|failureReason|recoverySuggestion|localizedDescription|displayName|displayTitle|buttonTitle|actionTitle|emptyTitle|emptyMessage)$|(Title|Subtitle|Label|Message|Text|Caption|Placeholder|Summary|Detail|Hint|Prompt|Header|Footer|Help|Tooltip|Reason|Explanation|Description)$/

/** The visible prose of a literal, with interpolations removed. */
/** The literal's text without its interpolations, which may nest parentheses at any depth. */
function staticText(literal: string): string {
  const body = literal.slice(1, -1)
  let out = ""
  for (let i = 0; i < body.length; i++) {
    if (body[i] === "\\" && body[i + 1] === "(") {
      let depth = 1
      i += 2
      while (i < body.length && depth > 0) {
        if (body[i] === "(") depth++
        else if (body[i] === ")") depth--
        i++
      }
      i--
      continue
    }
    out += body[i]
  }
  return out
}

export function isProse(literal: string): boolean {
  const text = staticText(literal)
  if (!/\p{L}/u.test(text)) return false
  if (/:\/\/|^\/|^www\.|\.(swift|png|json|plist|md)$/.test(text)) return false
  if (/^[a-z0-9_.\-]+$/.test(text)) return false // identifiers, keys, SF Symbols
  if (/^[A-Z0-9_]+$/.test(text) && text.length > 3) return false // CONSTANTS
  if (/^[a-z]+[A-Z]\w*$/.test(text)) return false // camelCase identifiers
  return /\s/.test(text) || /^\p{Lu}/u.test(text) || /[…?!.]$/.test(text)
}

/** Character ranges of the source inside `#if <condition>` (and not in its #else). */
export function conditionRanges(source: string, condition: string): [number, number][] {
  const ranges: [number, number][] = []
  const stack: { matches: boolean; start: number }[] = []
  let offset = 0
  for (const line of source.split("\n")) {
    const trimmed = line.trim()
    const directive = /^#(if|elseif|else|endif)\b(.*)$/.exec(trimmed)
    if (directive) {
      const [, kind, rest] = directive
      if (kind === "if") stack.push({ matches: new RegExp(`\\b${condition}\\b`).test(rest!) && !/!\s*${condition}/.test(rest!), start: offset + line.length })
      else {
        const frame = stack.at(-1)
        if (frame?.matches) ranges.push([frame.start, offset])
        if (kind === "endif") stack.pop()
        else if (frame) frame.matches = false
      }
    }
    offset += line.length + 1
  }
  return ranges
}

type Finding = { file: string; line: number; column: number; literal: Literal; sink: string }

/** Finds the innermost unclosed ( or [ before `pos` in code, stopping at a statement brace. */
export function enclosingOpen(code: string, pos: number): number | undefined {
  let depth = 0
  for (let p = pos - 1; p >= 0; p--) {
    const c = code[p]
    if (c === ")" || c === "]") depth++
    else if (c === "(" || c === "[") {
      if (depth === 0) return p
      depth--
    } else if ((c === "{" || c === "}" || c === ";") && depth === 0) return undefined
  }
  return undefined
}

export function argumentStart(code: string, open: number, pos: number): number {
  let depth = 0
  let start = open + 1
  for (let p = open + 1; p < pos; p++) {
    const c = code[p]
    if (c === "(" || c === "[" || c === "{") depth++
    else if (c === ")" || c === "]" || c === "}") depth--
    else if (c === "," && depth === 0) start = p + 1
  }
  return start
}

export function isFirstArgument(code: string, open: number, argStart: number): boolean {
  return argStart === open + 1
}

function declRanges(code: string): { name: string; start: number; end: number }[] {
  const ranges: { name: string; start: number; end: number }[] = []
  // `func name(…, x: T = .default) -> String {` (parameters may have defaults) or `var name: String {`
  const decl =
    /\bfunc\s+(\w+)\s*(?:<[^>{}]*>)?\([^{}]*?\)\s*(?:async\s*)?(?:throws\s*)?->\s*(?:String|LocalizedStringResource)\??\s*\{|\bvar\s+(\w+)\s*:\s*(?:String|LocalizedStringResource)\??\s*\{/g
  for (const match of code.matchAll(decl)) {
    const open = match.index! + match[0].length - 1
    let depth = 0
    let end = code.length
    for (let p = open; p < code.length; p++) {
      if (code[p] === "{") depth++
      else if (code[p] === "}") {
        depth--
        if (depth === 0) {
          end = p
          break
        }
      }
    }
    ranges.push({ name: (match[1] ?? match[2])!, start: open, end })
  }
  return ranges
}

/** #Preview bodies: sample UI that never ships. */
function previewRanges(code: string): [number, number][] {
  const ranges: [number, number][] = []
  for (const match of code.matchAll(/#Preview\b/g)) {
    let i = code.indexOf("{", match.index)
    if (i < 0) break
    const start = i
    let depth = 0
    for (; i < code.length; i++) {
      if (code[i] === "{") depth++
      else if (code[i] === "}" && --depth === 0) break
    }
    ranges.push([start, i])
  }
  return ranges
}

export function findUnlocalized(file: string, source: string, extracted: Set<string>): Finding[] {
  const { literals, code } = scan(source)
  const findings: Finding[] = []
  const decls = declRanges(code)
  const previews = previewRanges(code)
  // extract reads these regions from source, so their SwiftUI keys reach the catalog without the compiler
  const conditional = CONDITIONAL_SOURCES.flatMap((entry) => conditionRanges(source, entry.condition))
  // `// l10n-ignore` on a literal's line, or on its declaration's line, marks text that stays as is (brand names).
  const ignored = (offset: number) => {
    const start = source.lastIndexOf("\n", offset - 1) + 1
    const end = source.indexOf("\n", offset)
    return source.slice(start, end < 0 ? undefined : end).includes("l10n-ignore")
  }
  const lineStarts = [0]
  for (let i = 0; i < source.length; i++) if (source[i] === "\n") lineStarts.push(i + 1)
  const position = (offset: number) => {
    let lo = 0
    let hi = lineStarts.length - 1
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1
      if (lineStarts[mid]! <= offset) lo = mid
      else hi = mid - 1
    }
    return { line: lo + 1, column: offset - lineStarts[lo]! + 1 }
  }

  for (const literal of literals) {
    if (!literal.simple) continue
    const prose = isProse(literal.text)
    // a single lowercase word ("bio") is prose only where a label-like argument makes it UI text
    const word = !prose && /^"[a-z][a-z ]{1,30}"$/.test(literal.text)
    if (!prose && !word) continue
    const { line, column } = position(literal.start)
    if (extracted.has(`${file}:${line}:${column}`)) continue
    // string concatenation and String(format:) need a human
    const before = code.slice(Math.max(0, literal.start - 3), literal.start)
    const after = code.slice(literal.end, literal.end + 3)
    if (/\+\s*$/.test(before) || /^\s*\+/.test(after)) continue
    if (previews.some(([start, end]) => literal.start > start && literal.start < end)) continue

    let sink: string | undefined
    const open = enclosingOpen(code, literal.start)
    if (open !== undefined && code[open] === "(") {
      const head = code.slice(Math.max(0, open - 120), open)
      const callee = /([A-Za-z_][\w.]*)\s*$/.exec(head)?.[1] ?? ""
      // Attributes such as @available(message:) take compile-time literals only.
      if (/@[A-Za-z_][\w.]*\s*$/.test(head)) continue
      const last = callee.split(".").pop() ?? ""
      const argStart = argumentStart(code, open, literal.start)
      const argText = code.slice(argStart, literal.start)
      const label = /^\s*(\w+)\s*:/.exec(argText)?.[1]
      const between = label ? argText.replace(/^\s*\w+\s*:/, "") : argText
      // the literal must be the argument's value, possibly one branch of a ternary or ?? fallback
      const valuePosition = /^\s*$|(\?\?|\?|:)\s*$/.test(between)
      const firstUnlabeled = !label && isFirstArgument(code, open, argStart)
      if (valuePosition && SWIFTUI_LOCALIZING.test(last) && (firstUnlabeled || label === "title")) {
        if (prose && !conditional.some(([start, end]) => literal.start > start && literal.start < end)) sink = `${last}(String overload)`
      } else if (valuePosition && !NON_UI_CALLEE.test(last) && !/^(format|String)$/.test(label ?? "")) {
        const callSink = CALL_SINKS[last]
        const componentName = last.charAt(0).toUpperCase() + last.slice(1)
        if (callSink === "first" && isFirstArgument(code, open, argStart) && !label) sink = `${last}(…)`
        else if (Array.isArray(callSink) && label && callSink.includes(label)) sink = `${last}(${label}:)`
        else if (label && LABEL_SINKS.has(label)) sink = `${last}(${label}:)`
        else if (prose && firstUnlabeled && UI_COMPONENT.test(componentName)) sink = `${last}(…)`
        if (word && !(label && WORD_LABELS.has(label))) sink = undefined
      }
    } else if (open === undefined && prose) {
      const lineStart = source.lastIndexOf("\n", literal.start - 1) + 1
      const prefix = code.slice(lineStart, literal.start)
      const assignment = /\.(\w+)\s*=\s*(?:[^=()]*?(?:\?\?|\?|:)\s*)?$/.exec(prefix)
      if (assignment && ASSIGNMENT_SINKS.has(assignment[1]!)) sink = `.${assignment[1]} =`
      else {
        const decl = decls.find((range) => literal.start > range.start && literal.start < range.end)
        const result = /(^|\breturn|:|\?\?|\?|\{|\belse|\bin)\s*$/.test(prefix)
        if (decl && UI_DECL.test(decl.name) && result && !ignored(decl.start)) sink = `${decl.name} result`
      }
    }
    if (sink && !ignored(literal.start)) findings.push({ file, line, column, literal, sink })
  }
  return findings
}

async function swiftFiles(root: string): Promise<string[]> {
  const out: string[] = []
  async function walk(dir: string) {
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) await walk(full)
      else if (entry.name.endsWith(".swift")) out.push(full)
    }
  }
  await walk(root)
  return out
}

async function extractedLocations(): Promise<Set<string>> {
  const file = Bun.file(path.join(CACHE_DIR, "locations.json"))
  if (!(await file.exists())) {
    console.warn("! no cached locations; run `bun run l10n extract` first so already-localized literals are skipped")
    return new Set()
  }
  return new Set(await file.json())
}

export async function lint(paths: string[], options: { write: boolean }): Promise<number> {
  const roots = (paths.length ? paths : DEFAULT_ROOTS).map((p) => (path.isAbsolute(p) ? p : path.join(APPLE_ROOT, p)))
  const extracted = await extractedLocations()
  let total = 0
  const bySink = new Map<string, number>()
  for (const root of roots) {
    const files = root.endsWith(".swift") ? [root] : await swiftFiles(root)
    for (const absolute of files) {
      const file = path.relative(REPO_ROOT, absolute)
      if (DEV_ONLY_PATHS.some((part) => file.includes(part))) continue
      const source = await Bun.file(absolute).text()
      const findings = findUnlocalized(file, source, extracted)
      if (findings.length === 0) continue
      total += findings.length
      for (const finding of findings) {
        bySink.set(finding.sink, (bySink.get(finding.sink) ?? 0) + 1)
        if (!options.write) console.log(`${finding.file}:${finding.line}:${finding.column}: ${finding.sink} ${finding.literal.text}`)
      }
      if (options.write) {
        let updated = source
        for (const finding of [...findings].sort((a, b) => b.literal.start - a.literal.start)) {
          updated =
            updated.slice(0, finding.literal.start) +
            `String(localized: ${finding.literal.text})` +
            updated.slice(finding.literal.end)
        }
        await Bun.write(absolute, updated)
      }
    }
  }
  const summary = [...bySink].sort((a, b) => b[1] - a[1]).map(([sink, count]) => `${count} ${sink}`)
  console.log(`${options.write ? "wrapped" : "found"} ${total} unlocalized literals`)
  if (summary.length) console.log(summary.slice(0, 25).join("\n"))
  return total
}
