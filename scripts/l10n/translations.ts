// `status`, `export`, `import`, `check`: the translation round trip.
//
// Translators (us, with Claude) work on JSON files, never on the catalogs directly:
//   bun run l10n export --lang fa --out fa.json      # what fa still needs, with English, comments, usage
//   …translate fa.json into the import format…
//   bun run l10n import fa.json                       # validates, then writes every catalog that has the key
//
// Import format:
//   { "lang": "fa", "entries": [
//     { "key": "Settings", "value": "تنظیمات" },
//     { "key": "%lld members", "plural": { "one": "%lld عضو", "other": "%lld عضو" } },
//     { "key": "Cleaned up %lld chats and deleted %lld empty folders.",
//       "value": "…%#@chats@…%#@folders@…",
//       "substitutions": { "chats": { "argNum": 1, "plural": { "one": "%arg …", "other": "%arg …" } },
//                          "folders": { "argNum": 2, "plural": { … } } } },
//     { "key": "GitHub", "skip": true }                   # never translated (names, brands, symbols)
//   ] }
// "lang": "en" is how English plural forms get authored ("%lld members" -> one: "%lld member").

import path from "node:path"
import {
  englishValue,
  isTranslated,
  loadCatalogs,
  needsTranslation,
  saveCatalogs,
  type Catalog,
  type Entry,
  type Localization,
  type PluralForms,
} from "./catalog.ts"
import { APPLE_ROOT, CACHE_DIR, LANGUAGE_NAMES, LANGUAGES, REPO_ROOT, SIRI_VOCABULARY, type Language } from "./config.ts"
import { compareArgs, intPositions, parseFormat, pluralCategories } from "./format.ts"

type ImportEntry = {
  key: string
  value?: string
  plural?: Record<string, string>
  substitutions?: Record<string, { argNum: number; formatSpecifier?: string; plural: Record<string, string> }>
  skip?: boolean
}

/** Every key with the catalogs that hold it, deduplicated across catalogs. */
function uniqueKeys(catalogs: Catalog[]): Map<string, { entry: Entry; catalogs: Catalog[] }> {
  const keys = new Map<string, { entry: Entry; catalogs: Catalog[] }>()
  for (const catalog of catalogs) {
    for (const [key, entry] of Object.entries(catalog.data.strings)) {
      const existing = keys.get(key)
      if (existing) existing.catalogs.push(catalog)
      else keys.set(key, { entry, catalogs: [catalog] })
    }
  }
  return keys
}

/** A key with numbers whose English wording is not decided yet: no plural forms, substitutions or explicit value. */
function needsEnglishPlural(key: string, entry: Entry): boolean {
  return intPositions(key).length > 0 && !entry.localizations?.en
}

function pending(catalogs: Catalog[], language: string) {
  return [...uniqueKeys(catalogs)].filter(
    ([key, { entry, catalogs: holders }]) =>
      needsTranslation(key, entry) &&
      holders.some((catalog) => !isTranslated(catalog.data.strings[key]?.localizations?.[language])),
  )
}

export async function status() {
  const catalogs = await loadCatalogs()
  const keys = [...uniqueKeys(catalogs)].filter(([key, { entry }]) => needsTranslation(key, entry))
  console.log(`${keys.length} translatable strings across ${catalogs.length} catalogs`)
  const englishPlurals = keys.filter(([key, { entry }]) => needsEnglishPlural(key, entry))
  console.log(`English plural forms missing on ${englishPlurals.length} keys with numbers`)
  for (const language of LANGUAGES) {
    const missing = pending(catalogs, language).length
    const done = keys.length - missing
    const percent = keys.length ? Math.floor((done / keys.length) * 100) : 100
    console.log(`${language.padEnd(8)} ${String(percent).padStart(3)}%  ${done}/${keys.length}  (${LANGUAGE_NAMES[language]})`)
  }
}

export async function exportStrings(language: string, out?: string, limit?: number, all = false) {
  const catalogs = await loadCatalogs()
  const contextsFile = Bun.file(path.join(CACHE_DIR, "contexts.json"))
  const contexts: Record<string, string[]> = (await contextsFile.exists()) ? await contextsFile.json() : {}
  const english = language === "en"
  const rows = english
    ? [...uniqueKeys(catalogs)].filter(
        ([key, { entry }]) =>
          needsTranslation(key, entry) && needsEnglishPlural(key, entry),
      )
    : all
      ? [...uniqueKeys(catalogs)].filter(([key, { entry }]) => needsTranslation(key, entry))
      : pending(catalogs, language)
  const items = rows.slice(0, limit ?? rows.length).map(([key, { entry, catalogs: holders }]) => {
    const source = englishValue(key, entry)
    const enLocalization = entry.localizations?.en
    const numbers = intPositions(source)
    return {
      key,
      english: source,
      ...(enLocalization?.variations?.plural ? { englishPlural: flattenPlural(enLocalization.variations.plural) } : {}),
      ...(entry.comment ? { comment: entry.comment } : {}),
      ...(numbers.length === 1 ? { needs: `plural forms: ${pluralCategories(language).join(", ")}` } : {}),
      ...(numbers.length > 1 ? { needs: `numbers at positions ${numbers.join(", ")}: use substitutions if any of them changes the wording` } : {}),
      ...(current(entry.localizations?.[language]) ? { current: current(entry.localizations?.[language]) } : {}),
      apps: holders.map((catalog) => catalog.name),
      usedAt: contexts[key] ?? [],
    }
  })
  const payload = { lang: language, count: items.length, total: rows.length, entries: items }
  const text = JSON.stringify(payload, null, 2) + "\n"
  if (out) {
    await Bun.write(out, text)
    console.log(`${items.length} of ${rows.length} strings for ${language} -> ${out}`)
  } else {
    process.stdout.write(text)
  }
}

/** The stored translation, for review in `export --all`. */
function current(localization: Localization | undefined): unknown {
  if (!isTranslated(localization)) return undefined
  if (localization?.variations?.plural) return { plural: flattenPlural(localization.variations.plural) }
  return localization?.stringUnit?.value
}

function flattenPlural(forms: PluralForms): Record<string, string> {
  return Object.fromEntries(Object.entries(forms).map(([category, form]) => [category, form.stringUnit.value]))
}

function pluralForms(values: Record<string, string>): PluralForms {
  return Object.fromEntries(
    Object.entries(values).map(([category, value]) => [category, { stringUnit: { state: "translated", value } }]),
  )
}

/** Validates one translation; returns the localization to store or an error. */
export function buildLocalization(key: string, source: string, language: string, item: ImportEntry): Localization | string {
  const sourceFormat = parseFormat(source)
  if (sourceFormat.error) return `source format: ${sourceFormat.error}`
  const required = pluralCategories(language)
  const checkForms = (forms: Record<string, string>, omittable: number[], label: string) => {
    const categories = Object.keys(forms)
    const missing = required.filter((category) => !categories.includes(category))
    if (missing.length) return `${label} misses plural forms ${missing.join(", ")}`
    const unknown = categories.filter((category) => !required.includes(category) && category !== "zero")
    if (unknown.length) return `${label} has plural forms ${unknown.join(", ")} that ${language} does not use`
    for (const [category, text] of Object.entries(forms)) {
      if (!text.trim()) return `${label}.${category} is empty`
      const error = compareArgs(sourceFormat, parseFormat(text), omittable)
      if (error) return `${label}.${category} ${error}`
    }
    return undefined
  }

  if (item.plural) {
    const numbers = intPositions(source)
    if (numbers.length !== 1) return `plural needs exactly one number in the source; use substitutions (source has ${numbers.length})`
    const error = checkForms(item.plural, numbers, "plural")
    if (error) return error
    return { variations: { plural: pluralForms(item.plural) } }
  }

  if (item.value === undefined || !item.value.trim()) return "missing value"
  const targetFormat = parseFormat(item.value)
  if (item.substitutions) {
    const names = Object.keys(item.substitutions)
    const tokens = targetFormat.tokens
    if (names.sort().join() !== [...tokens].sort().join()) return `substitution names ${names.join(", ")} do not match tokens ${tokens.join(", ")}`
    const covered = new Map(targetFormat.args)
    const substitutions: Localization["substitutions"] = {}
    for (const [name, substitution] of Object.entries(item.substitutions)) {
      const kind = sourceFormat.args.get(substitution.argNum)
      if (kind !== "int") return `substitution ${name} points at argument ${substitution.argNum}, which is not a number`
      covered.set(substitution.argNum, "int")
      for (const [category, text] of Object.entries(substitution.plural)) {
        if (/%(\d+\$)?[-+ 0#]*\d*(ll|l)?[dDuU]/.test(text)) return `substitution ${name}.${category} should use %arg, not a format specifier`
        if (!text.trim() && category !== "zero") return `substitution ${name}.${category} is empty`
      }
      const missing = required.filter((category) => !(category in substitution.plural))
      if (missing.length) return `substitution ${name} misses plural forms ${missing.join(", ")}`
      substitutions[name] = {
        argNum: substitution.argNum,
        formatSpecifier: substitution.formatSpecifier ?? "lld",
        variations: { plural: pluralForms(substitution.plural) },
      }
    }
    const error = compareArgs(sourceFormat, { args: covered, tokens: [] })
    if (error) return error
    return { stringUnit: { state: "translated", value: item.value }, substitutions }
  }

  const error = compareArgs(sourceFormat, targetFormat)
  if (error) return error
  return { stringUnit: { state: "translated", value: item.value } }
}

export async function importTranslations(files: string[], options: { dryRun?: boolean } = {}): Promise<boolean> {
  const catalogs = await loadCatalogs()
  const keys = uniqueKeys(catalogs)
  let ok = true
  for (const file of files) {
    const payload = (await Bun.file(file).json()) as { lang: string; entries: ImportEntry[] }
    const language = payload.lang
    if (language !== "en" && !(LANGUAGES as readonly string[]).includes(language)) throw new Error(`${file}: unknown lang ${language}`)
    let written = 0
    const errors: string[] = []
    for (const item of payload.entries) {
      const found = keys.get(item.key)
      if (!found) {
        errors.push(`${JSON.stringify(item.key)}: not in any catalog`)
        continue
      }
      if (item.skip) {
        for (const catalog of found.catalogs) {
          catalog.data.strings[item.key]!.shouldTranslate = false
          catalog.dirty = true
        }
        written++
        continue
      }
      const localization = buildLocalization(item.key, englishValue(item.key, found.entry), language, item)
      if (typeof localization === "string") {
        errors.push(`${JSON.stringify(item.key)}: ${localization}`)
        continue
      }
      for (const catalog of found.catalogs) {
        const entry = catalog.data.strings[item.key]!
        entry.localizations = { ...entry.localizations, [language]: structuredClone(localization) }
        catalog.dirty = true
      }
      written++
    }
    console.log(`${path.relative(process.cwd(), file)} (${language}): ${written} ${options.dryRun ? "valid" : "written"}, ${errors.length} rejected`)
    for (const error of errors) console.log(`  ✗ ${error}`)
    if (errors.length) ok = false
  }
  if (options.dryRun) return ok
  const saved = await saveCatalogs(catalogs)
  if (saved.length) console.log(`saved ${saved.join(", ")}`)
  return ok
}

/** Siri example phrases missing for English or a shipped language. */
export async function siriPhraseProblems(root = path.join(APPLE_ROOT, SIRI_VOCABULARY.root)): Promise<string[]> {
  const problems: string[] = []
  for (const language of ["en", ...LANGUAGES]) {
    const file = Bun.file(path.join(root, `${language}.lproj`, "AppIntentVocabulary.plist"))
    const text = (await file.exists()) ? await file.text() : ""
    for (const intent of SIRI_VOCABULARY.intents) {
      const examples = new RegExp(
        `<string>${intent}</string>\\s*<key>IntentExamples</key>\\s*<array>\\s*<string>[^<]*\\S[^<]*</string>`,
      )
      if (!examples.test(text)) problems.push(`${language}: no Siri example phrase for ${intent} in ${SIRI_VOCABULARY.root}`)
    }
  }
  return problems
}

export async function check(options: { strict: boolean }): Promise<boolean> {
  const catalogs = await loadCatalogs()
  const problems: string[] = await siriPhraseProblems()
  const warnings: string[] = []
  for (const [key, { entry, catalogs: holders }] of uniqueKeys(catalogs)) {
    if (!needsTranslation(key, entry)) continue
    const source = englishValue(key, entry)
    if (needsEnglishPlural(source, entry)) {
      warnings.push(`en: ${JSON.stringify(key)} has a number but no English plural forms`)
    }
    for (const language of LANGUAGES) {
      const serialized = new Set<string>()
      for (const catalog of holders) {
        const localization = catalog.data.strings[key]?.localizations?.[language]
        if (!isTranslated(localization)) {
          problems.push(`${language}: ${JSON.stringify(key)} untranslated in ${catalog.name}`)
          continue
        }
        serialized.add(JSON.stringify(localization))
        const error = validateStored(source, language, localization!)
        if (error) problems.push(`${language}: ${JSON.stringify(key)} ${error}`)
      }
      if (serialized.size > 1) problems.push(`${language}: ${JSON.stringify(key)} translated differently across ${holders.map((c) => c.name).join(", ")}`)
    }
  }
  const unique = [...new Set(problems)]
  for (const line of unique.slice(0, 60)) console.log(`✗ ${line}`)
  if (unique.length > 60) console.log(`… and ${unique.length - 60} more`)
  for (const line of warnings.slice(0, options.strict ? 60 : 10)) console.log(`! ${line}`)
  if (warnings.length > (options.strict ? 60 : 10)) console.log(`! … ${warnings.length} English plural warnings in all`)
  const failed = unique.length > 0 || (options.strict && warnings.length > 0)
  console.log(failed ? `l10n check failed: ${unique.length} problems, ${warnings.length} warnings` : `l10n check passed (${warnings.length} warnings)`)
  return !failed
}

function validateStored(source: string, language: string, localization: Localization): string | undefined {
  const item: ImportEntry = { key: source }
  if (localization.variations?.plural) item.plural = flattenPlural(localization.variations.plural)
  else item.value = localization.stringUnit?.value
  if (localization.substitutions) {
    item.substitutions = Object.fromEntries(
      Object.entries(localization.substitutions).map(([name, substitution]) => [
        name,
        { argNum: substitution.argNum, formatSpecifier: substitution.formatSpecifier, plural: flattenPlural(substitution.variations.plural) },
      ]),
    )
  }
  const result = buildLocalization(source, source, language, item)
  return typeof result === "string" ? result : undefined
}

export const _forTests = { uniqueKeys, REPO_ROOT, LANGUAGES: LANGUAGES as readonly Language[] }
