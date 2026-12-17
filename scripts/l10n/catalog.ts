// Reads and writes Xcode String Catalogs (.xcstrings) byte-for-byte the way Xcode does,
// so a round trip through these scripts never reorders or reformats a catalog.

import path from "node:path"
import { APPLE_ROOT, CATALOGS, type CatalogConfig } from "./config.ts"

export type StringUnit = { state: string; value: string }
export type PluralForms = Record<string, { stringUnit: StringUnit }>
export type Substitution = {
  argNum: number
  formatSpecifier: string
  variations: { plural: PluralForms }
}
export type Localization = {
  stringUnit?: StringUnit
  variations?: { plural?: PluralForms; device?: unknown }
  substitutions?: Record<string, Substitution>
}
export type Entry = {
  comment?: string
  extractionState?: string
  localizations?: Record<string, Localization>
  shouldTranslate?: boolean
}
export type CatalogFile = { sourceLanguage: string; strings: Record<string, Entry>; version: string }

export type Catalog = CatalogConfig & { absPath: string; data: CatalogFile; dirty: boolean }

const collator = new Intl.Collator("en")

export async function loadCatalogs(): Promise<Catalog[]> {
  return Promise.all(CATALOGS.map(loadCatalog))
}

export async function loadCatalog(config: CatalogConfig): Promise<Catalog> {
  const absPath = path.join(APPLE_ROOT, config.path)
  const data = JSON.parse(await Bun.file(absPath).text()) as CatalogFile
  return { ...config, absPath, data, dirty: false }
}

export async function saveCatalogs(catalogs: Catalog[]): Promise<string[]> {
  const written: string[] = []
  for (const catalog of catalogs) {
    if (!catalog.dirty) continue
    await Bun.write(catalog.absPath, serialize(catalog.data))
    catalog.dirty = false
    written.push(catalog.path)
  }
  return written
}

/** Xcode's layout: `"key" : value`, two-space indent, sorted keys, empty objects with a blank line. */
export function serialize(value: unknown): string {
  return write(value, "")
}

function write(value: unknown, indent: string): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value)
  if (Array.isArray(value)) {
    if (value.length === 0) return "[\n\n" + indent + "]"
    const inner = indent + "  "
    return "[\n" + value.map((item) => inner + write(item, inner)).join(",\n") + "\n" + indent + "]"
  }
  const keys = Object.keys(value as Record<string, unknown>).sort(collator.compare)
  if (keys.length === 0) return "{\n\n" + indent + "}"
  const inner = indent + "  "
  const body = keys
    .map((key) => inner + JSON.stringify(key) + " : " + write((value as Record<string, unknown>)[key], inner))
    .join(",\n")
  return "{\n" + body + "\n" + indent + "}"
}

/** The English text for a key: an explicit en value when Xcode stored one, else the key. */
/** The English text with its real format arguments: the key itself when English uses substitution tokens. */
export function englishValue(key: string, entry: Entry): string {
  const en = entry.localizations?.en
  if (en?.substitutions) return key
  return en?.stringUnit?.value ?? key
}

export function hasLetters(text: string): boolean {
  return /\p{L}/u.test(text.replace(/%(\d+\$)?[-+ 0#]*\d*(\.\d+)?(hh|h|ll|l|q|L|z|t|j)?[@dDuUxXoOfeEgGcCsSpaAi]/g, ""))
}

/** Whether translators should see this key at all. */
export function needsTranslation(key: string, entry: Entry): boolean {
  if (entry.shouldTranslate === false) return false
  if (entry.extractionState === "stale") return false
  return hasLetters(englishValue(key, entry))
}

export function isTranslated(localization: Localization | undefined): boolean {
  if (!localization) return false
  if (localization.stringUnit && localization.stringUnit.state !== "new" && localization.stringUnit.value !== "") {
    return true
  }
  const plural = localization.variations?.plural
  if (plural) return Object.values(plural).every((form) => form.stringUnit.state !== "new")
  return false
}
