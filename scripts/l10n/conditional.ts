// Strings in code the export build never compiles: `#if SPARKLE` (the direct macOS release) is off in
// Debug, so Xcode extracts nothing there. Those keys are read from source instead and added to the
// catalogs as "manual" entries, so release builds find their translations.
//
// It reads the literal key of `String(localized: "…")`, `LocalizedStringResource("…")` and SwiftUI views
// that take a LocalizedStringKey (Text("…"), Button("…"), …) inside regions guarded by the condition.
// Interpolations become %@ unless CONDITIONAL_SOURCES names them as integers.

import path from "node:path"
import { APPLE_ROOT } from "./config.ts"
import { argumentStart, conditionRanges, enclosingOpen, isFirstArgument, scan, SWIFTUI_LOCALIZING } from "./literals.ts"

/** The catalog key Swift builds for a literal: each interpolation becomes a format specifier. */
export function formatKey(literal: string, integers: Set<string>): string {
  const body = literal.slice(1, -1)
  let out = ""
  for (let i = 0; i < body.length; i++) {
    if (body[i] === "\\" && body[i + 1] === "(") {
      let depth = 1
      let j = i + 2
      while (j < body.length && depth > 0) {
        if (body[j] === "(") depth++
        else if (body[j] === ")") depth--
        j++
      }
      const expression = body.slice(i + 2, j - 1).trim()
      out += integers.has(expression) ? "%lld" : "%@"
      i = j - 1
      continue
    }
    if (body[i] === "%") out += "%%"
    else if (body[i] === "\\" && body[i + 1] === '"') {
      out += '"'
      i++
    } else out += body[i]
  }
  return out
}

export function conditionalKeys(source: string, condition: string, integers: Set<string>): string[] {
  const ranges = conditionRanges(source, condition)
  const { literals, code } = scan(source)
  const keys: string[] = []
  for (const literal of literals) {
    if (!literal.simple || !ranges.some(([start, end]) => literal.start > start && literal.start < end)) continue
    const open = enclosingOpen(code, literal.start)
    if (open === undefined || code[open] !== "(") continue
    const callee = /([A-Za-z_][\w.]*)\s*$/.exec(code.slice(Math.max(0, open - 120), open))?.[1] ?? ""
    const last = callee.split(".").pop() ?? ""
    const argStart = argumentStart(code, open, literal.start)
    const argText = code.slice(argStart, literal.start)
    const label = /^\s*(\w+)\s*:/.exec(argText)?.[1]
    const between = label ? argText.replace(/^\s*\w+\s*:/, "") : argText
    if (!/^\s*$|(\?\?|\?|:)\s*$/.test(between)) continue
    const first = isFirstArgument(code, open, argStart)
    const localized =
      (last === "String" && label === "localized") ||
      (last === "LocalizedStringResource" && first && !label) ||
      (SWIFTUI_LOCALIZING.test(last) && first && (!label || label === "title"))
    if (localized) keys.push(formatKey(literal.text, integers))
  }
  return keys
}

export async function conditionalSourceKeys(files: string[], condition: string, integers: string[]): Promise<string[]> {
  const keys = new Set<string>()
  for (const file of files) {
    const source = await Bun.file(path.join(APPLE_ROOT, file)).text()
    for (const key of conditionalKeys(source, condition, new Set(integers))) keys.add(key)
  }
  return [...keys]
}
