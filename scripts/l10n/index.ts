#!/usr/bin/env bun
// Inline localization tooling. See scripts/l10n/README.md.

import { extract } from "./extract.ts"

const [command, ...rest] = process.argv.slice(2)
const flags = new Set(rest.filter((arg) => arg.startsWith("--")))
const positional = rest.filter((arg) => !arg.startsWith("--"))
const option = (name: string) => {
  const index = rest.indexOf(`--${name}`)
  return index >= 0 ? rest[index + 1] : undefined
}

const usage = `usage: bun run l10n <command>
  extract [--skip-build]          export strings from code into every catalog (heavy: builds both apps)
  status                          translation coverage per language
  export --lang <code> [--out f] [--all]  strings one language still needs (--all: every string, for review)
  import <file.json> [...] [--dry-run]  validate translations and write them back (--dry-run: only validate)
  check [--strict]                fail when a shipped language misses strings or a translation is malformed
  lint [paths...]                 user-facing string literals that are not localized
  codemod [paths...]              wrap those literals in String(localized:)`

switch (command) {
  case "extract":
    await extract({ skipBuild: flags.has("--skip-build") })
    break
  case "status": {
    const { status } = await import("./translations.ts")
    await status()
    break
  }
  case "export": {
    const { exportStrings } = await import("./translations.ts")
    const lang = option("lang")
    if (!lang) throw new Error("export needs --lang")
    await exportStrings(lang, option("out"), option("limit") ? Number(option("limit")) : undefined, flags.has("--all"))
    break
  }
  case "import": {
    const { importTranslations } = await import("./translations.ts")
    const files = positional.filter((arg) => arg !== option("lang"))
    if (files.length === 0) throw new Error("import needs a file")
    if (!(await importTranslations(files, { dryRun: flags.has("--dry-run") }))) process.exit(1)
    break
  }
  case "check": {
    const { check } = await import("./translations.ts")
    if (!(await check({ strict: flags.has("--strict") }))) process.exit(1)
    break
  }
  case "lint":
  case "codemod": {
    const { lint } = await import("./literals.ts")
    const findings = await lint(positional, { write: command === "codemod" })
    if (command === "lint" && findings > 0) process.exit(1)
    break
  }
  default:
    console.log(usage)
    process.exit(command ? 1 : 0)
}
