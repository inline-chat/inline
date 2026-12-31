/**
 * Which code gets syntax colors: the Mac's languages and limits
 * (`CodeSyntaxHighlighter.swift`). Apart from the lexer, which is a chunk of
 * its own.
 */

export type CodeLanguage = "swift" | "ts" | "tsx" | "js" | "python" | "bash" | "html" | "css" | "json" | "yaml" | "go" | "rust"

const languages: ReadonlyMap<string, CodeLanguage> = new Map<string, CodeLanguage>([
  ["swift", "swift"],
  ["swift5", "swift"],
  ["swift6", "swift"],
  ["typescript", "ts"],
  ["ts", "ts"],
  ["javascript", "js"],
  ["js", "js"],
  ["tsx", "tsx"],
  ["jsx", "js"],
  ["python", "python"],
  ["py", "python"],
  ["python3", "python"],
  ["bash", "bash"],
  ["sh", "bash"],
  ["shell", "bash"],
  ["zsh", "bash"],
  ["html", "html"],
  ["htm", "html"],
  ["css", "css"],
  ["scss", "css"],
  ["json", "json"],
  ["jsonc", "json"],
  ["yaml", "yaml"],
  ["yml", "yaml"],
  ["go", "go"],
  ["golang", "go"],
  ["rust", "rust"],
  ["rs", "rust"],
])

/** The language a code block names, when its code can be colored. */
export const codeLanguage = (name: string | undefined): CodeLanguage | undefined =>
  name === undefined ? undefined : languages.get(name.trim().toLowerCase())

/** Longer code stays plain. */
export const MAX_COLORED_LENGTH = 100_000
export const MAX_COLORED_LINES = 5_000

export const isColorable = (code: string): boolean => {
  if (code.length > MAX_COLORED_LENGTH) return false
  let breaks = 0
  for (let at = code.indexOf("\n"); at !== -1; at = code.indexOf("\n", at + 1)) if (++breaks >= MAX_COLORED_LINES) return false
  return true
}
