// `extract`: refresh every catalog from code.
//
// 1. `xcodebuild -exportLocalizations` per app scheme. Xcode syncs the app and extension catalogs itself,
//    and its XLIFF carries the strings of linked package targets too (packages have no catalogs).
// 2. Package keys are merged into the catalogs whose bundles run that package code, as "manual" entries,
//    since package code looks strings up in the main bundle. So are the server's push strings.
// 3. Keys gone from code (Xcode's "stale", or manual keys no package uses anymore) are dropped.
// 4. Translations are shared: a key translated in one catalog fills the same key in the others.
// 5. Source locations of every key are cached for `export`, so translators see where a string is used.

import { createHash } from "node:crypto"
import { mkdir, readdir, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { hasLetters, loadCatalogs, saveCatalogs, type Catalog, type Entry } from "./catalog.ts"
import { APPLE_ROOT, CACHE_DIR, CATALOGS, CONDITIONAL_SOURCES, EXPORT_SCHEMES, MANUAL_SOURCES, REPO_ROOT, UNSHIPPED_PACKAGES } from "./config.ts"
import { conditionalSourceKeys } from "./conditional.ts"

type PackageString = { key: string; comment?: string; english?: string }

export function derivedDataPath(): string {
  const hash = createHash("sha1").update(REPO_ROOT).digest("hex").slice(0, 12)
  return path.join(os.homedir(), "Library/Caches/inline-l10n", hash, "DerivedData")
}

export async function extract(options: { skipBuild?: boolean }) {
  const exportRoot = path.join(CACHE_DIR, "export")
  if (!options.skipBuild) {
    await rm(exportRoot, { recursive: true, force: true })
    for (const { name, scheme, sdk } of EXPORT_SCHEMES) await runExport(name, scheme, sdk, path.join(exportRoot, name))
  }

  const packageStrings = new Map<string, Map<string, PackageString>>()
  for (const { name } of EXPORT_SCHEMES) {
    const xliff = path.join(exportRoot, name, "en.xcloc/Localized Contents/en.xliff")
    if (!(await Bun.file(xliff).exists())) throw new Error(`missing ${xliff}; run extract without --skip-build`)
    for (const [target, strings] of parsePackageStrings(await Bun.file(xliff).text())) {
      const merged = packageStrings.get(target) ?? new Map()
      for (const [key, value] of strings) merged.set(key, value)
      packageStrings.set(target, merged)
    }
  }

  for (const source of MANUAL_SOURCES) {
    const module = await import(path.join(REPO_ROOT, source.module))
    const strings = new Map<string, PackageString>()
    for (const key of Object.values(module[source.export] as Record<string, string>)) {
      strings.set(key, { key, comment: source.comment })
    }
    packageStrings.set(source.module, strings)
  }

  for (const source of CONDITIONAL_SOURCES) {
    const files: string[] = []
    for (const root of source.roots) {
      for await (const file of new Bun.Glob(`${root}/**/*.swift`).scan({ cwd: APPLE_ROOT })) {
        if ((await Bun.file(path.join(APPLE_ROOT, file)).text()).includes(`#if ${source.condition}`)) files.push(file)
      }
    }
    const strings = new Map<string, PackageString>()
    for (const key of await conditionalSourceKeys(files, source.condition, source.integers)) {
      strings.set(key, { key, comment: source.comment })
    }
    packageStrings.set(`#if ${source.condition}`, strings)
  }

  const catalogs = await loadCatalogs()
  const report: string[] = []
  for (const catalog of catalogs) {
    const sources = [
      ...MANUAL_SOURCES.filter((source) => source.catalogs.includes(catalog.name)).map((source) => source.module),
      ...CONDITIONAL_SOURCES.filter((source) => source.catalogs.includes(catalog.name)).map((source) => `#if ${source.condition}`),
    ]
    report.push(mergePackageKeys(catalog, packageStrings, sources))
  }
  report.push(...shareTranslations(catalogs))
  const written = await saveCatalogs(catalogs)

  const { contexts, locations } = await collectContexts()
  await Bun.write(path.join(CACHE_DIR, "contexts.json"), JSON.stringify(contexts))
  await Bun.write(path.join(CACHE_DIR, "locations.json"), JSON.stringify(locations))

  console.log(report.filter(Boolean).join("\n"))
  console.log(`package targets: ${[...packageStrings.keys()].sort().join(", ")}`)
  const mapped = new Set([...CATALOGS.flatMap((catalog) => catalog.packages), ...MANUAL_SOURCES.map((source) => source.module), ...CONDITIONAL_SOURCES.map((source) => `#if ${source.condition}`), ...UNSHIPPED_PACKAGES])
  const unmapped = [...packageStrings].filter(([target, strings]) => !mapped.has(target) && strings.size > 0)
  for (const [target, strings] of unmapped) {
    console.warn(`warning: ${target} has ${strings.size} strings but no catalog in config.ts CATALOGS; they are not shipped`)
  }
  console.log(`contexts for ${Object.keys(contexts).length} keys; wrote ${written.join(", ") || "nothing"}`)
}

async function runExport(name: string, scheme: string, sdk: string | undefined, outDir: string) {
  await mkdir(outDir, { recursive: true })
  const log = path.join(CACHE_DIR, `export-${name}.log`)
  console.log(`exporting ${scheme}${sdk ? ` (${sdk})` : ""}; log: ${path.relative(REPO_ROOT, log)}`)
  const proc = Bun.spawn(
    [
      "xcodebuild",
      "-exportLocalizations",
      "-project", path.join(APPLE_ROOT, "Inline.xcodeproj"),
      "-scheme", scheme,
      ...(sdk ? ["-sdk", sdk] : []),
      "-localizationPath", outDir,
      "-exportLanguage", "en",
      "-derivedDataPath", derivedDataPath(),
      "CODE_SIGNING_ALLOWED=NO",
    ],
    { cwd: APPLE_ROOT, stdout: Bun.file(log), stderr: "pipe" },
  )
  const stderr = await new Response(proc.stderr).text()
  if ((await proc.exited) !== 0) {
    const tail = (await Bun.file(log).text()).split("\n").filter((line) => /error:/.test(line)).slice(-20)
    throw new Error(`xcodebuild -exportLocalizations ${scheme} failed\n${tail.join("\n")}\n${stderr.slice(-2000)}`)
  }
}

/** Strings of package targets in an exported XLIFF, keyed by "Pkg/Sources/Target". */
export function parsePackageStrings(xliff: string): Map<string, Map<string, PackageString>> {
  const result = new Map<string, Map<string, PackageString>>()
  for (const file of xliff.matchAll(/<file original="([^"]*)"[^>]*>([\s\S]*?)<\/file>/g)) {
    const target = /([A-Za-z0-9]+\/Sources\/[A-Za-z0-9]+)\//.exec(unescapeXml(file[1]!))?.[1]
    if (!target || !/\.strings(dict)?$/.test(file[1]!)) continue
    const strings = result.get(target) ?? new Map<string, PackageString>()
    for (const unit of file[2]!.matchAll(/<trans-unit id="([^"]*)"[^>]*>([\s\S]*?)<\/trans-unit>/g)) {
      const key = unescapeXml(unit[1]!)
      const note = /<note>([\s\S]*?)<\/note>/.exec(unit[2]!)?.[1]
      const comment = note && note !== "No comment provided by engineer." ? unescapeXml(note) : undefined
      const english = unescapeXml(/<source>([\s\S]*?)<\/source>/.exec(unit[2]!)?.[1] ?? key)
      strings.set(key, { key, comment, english })
    }
    result.set(target, strings)
  }
  return result
}

function unescapeXml(text: string): string {
  return text
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, code) => String.fromCodePoint(parseInt(code, 16)))
    .replace(/&amp;/g, "&")
}

function mergePackageKeys(
  catalog: Catalog,
  packageStrings: Map<string, Map<string, PackageString>>,
  extraSources: string[],
): string {
  const wanted = new Map<string, PackageString>()
  for (const target of [...catalog.packages, ...extraSources]) {
    for (const [key, value] of packageStrings.get(target) ?? []) {
      // Nothing to translate, and Xcode cannot name a symbol for a manual key like "%@: %@".
      if (hasLetters(key)) wanted.set(key, value)
    }
  }

  const strings = catalog.data.strings
  let added = 0
  let removed = 0
  for (const [key, entry] of Object.entries(strings)) {
    const stale = entry.extractionState === "stale"
    const orphanedManual = entry.extractionState === "manual" && !wanted.has(key)
    if (stale && wanted.has(key)) {
      entry.extractionState = "manual"
      catalog.dirty = true
    } else if (stale || orphanedManual) {
      delete strings[key]
      removed++
      catalog.dirty = true
    }
  }
  for (const [key, value] of wanted) {
    if (strings[key]) continue
    const entry: Entry = { extractionState: "manual" }
    if (value.comment) entry.comment = value.comment
    // A key of its own (`defaultValue:`) would show as itself in English.
    if (value.english && value.english !== key) {
      entry.localizations = { en: { stringUnit: { state: "translated", value: value.english } } }
    }
    strings[key] = entry
    added++
    catalog.dirty = true
  }
  return added || removed ? `${catalog.name}: +${added} package keys, -${removed} unused keys` : ""
}

function shareTranslations(catalogs: Catalog[]): string[] {
  const best = new Map<string, Map<string, unknown>>()
  for (const catalog of catalogs) {
    for (const [key, entry] of Object.entries(catalog.data.strings)) {
      for (const [language, localization] of Object.entries(entry.localizations ?? {})) {
        if (language === "en") continue
        const byLanguage = best.get(key) ?? new Map()
        if (!byLanguage.has(language)) byLanguage.set(language, localization)
        best.set(key, byLanguage)
      }
    }
  }
  const filled = new Map<string, number>()
  for (const catalog of catalogs) {
    for (const [key, entry] of Object.entries(catalog.data.strings)) {
      for (const [language, localization] of best.get(key) ?? []) {
        if (entry.localizations?.[language]) continue
        entry.localizations = { ...entry.localizations, [language]: structuredClone(localization) as never }
        catalog.dirty = true
        filled.set(catalog.name, (filled.get(catalog.name) ?? 0) + 1)
      }
    }
  }
  return [...filled].map(([name, count]) => `${name}: ${count} translations shared from other catalogs`)
}

/**
 * From the compiler's .stringsdata files: key -> a few "path:line" usages (context for translators),
 * and every "path:line:column" of a literal the compiler extracted (so `lint` skips localized literals).
 */
async function collectContexts(): Promise<{ contexts: Record<string, string[]>; locations: string[] }> {
  const contexts: Record<string, Set<string>> = {}
  const locations = new Set<string>()
  const root = path.join(derivedDataPath(), "Build/Intermediates.noindex")
  const files: string[] = []
  async function walk(dir: string) {
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) await walk(full)
      else if (entry.name.endsWith(".stringsdata")) files.push(full)
    }
  }
  await walk(root)
  for (const file of files) {
    let data: {
      source?: string
      tables?: Record<string, { key: string; location?: { startingLine: number; startingColumn: number } }[]>
    }
    try {
      data = JSON.parse(await Bun.file(file).text())
    } catch {
      continue
    }
    if (!data.source || !data.source.startsWith(REPO_ROOT)) continue
    const source = path.relative(REPO_ROOT, data.source)
    for (const entries of Object.values(data.tables ?? {})) {
      for (const item of entries) {
        const set = (contexts[item.key] ??= new Set())
        set.add(`${source}:${item.location?.startingLine ?? 0}`)
        if (item.location) locations.add(`${source}:${item.location.startingLine}:${item.location.startingColumn}`)
      }
    }
  }
  return {
    contexts: Object.fromEntries(Object.entries(contexts).map(([key, set]) => [key, [...set].sort().slice(0, 4)])),
    locations: [...locations].sort(),
  }
}
