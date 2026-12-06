/**
 * The languages of message translation (Mac `UserLocale`, `LanguageDetector`):
 * which language the viewer reads, and whether a message is written in
 * another one.
 *
 * Detection uses the browser's own language detector where there is one
 * (Chrome's `LanguageDetector`); elsewhere it falls back to the writing
 * system: a message in another script than the viewer's language is in
 * another language. That fallback misses one Latin-script language
 * translated to another (French for an English reader); it never asks for a
 * translation the reader does not need.
 *
 * Framework-free.
 */

/** The viewer's language as the server takes it: the primary subtag, except Chinese, which keeps its script. */
export const targetLanguage = (languages: readonly string[]): string => {
  const first = (languages[0] ?? "en").trim()
  const [primary = "en", ...rest] = first.split("-")
  const code = primary.toLowerCase()
  if (code !== "zh") return code || "en"
  const parts = rest.map((part) => part.toLowerCase())
  const traditional = parts.includes("hant") || parts.some((part) => part === "tw" || part === "hk" || part === "mo")
  return traditional ? "zh-Hant" : "zh-Hans"
}

type Script = "latin" | "arabic" | "cyrillic" | "greek" | "hebrew" | "han" | "kana" | "hangul" | "devanagari" | "thai" | "armenian" | "georgian"

const SCRIPTS: readonly [Script, RegExp][] = [
  ["kana", /[\p{Script=Hiragana}\p{Script=Katakana}]/u],
  ["hangul", /\p{Script=Hangul}/u],
  ["han", /\p{Script=Han}/u],
  ["arabic", /\p{Script=Arabic}/u],
  ["cyrillic", /\p{Script=Cyrillic}/u],
  ["greek", /\p{Script=Greek}/u],
  ["hebrew", /\p{Script=Hebrew}/u],
  ["devanagari", /\p{Script=Devanagari}/u],
  ["thai", /\p{Script=Thai}/u],
  ["armenian", /\p{Script=Armenian}/u],
  ["georgian", /\p{Script=Georgian}/u],
  ["latin", /\p{Script=Latin}/u],
]

/** The script each language is written in (the ones a reader commonly sets); others count as Latin. */
const LANGUAGE_SCRIPT: Readonly<Record<string, Script>> = {
  ar: "arabic",
  fa: "arabic",
  ur: "arabic",
  ps: "arabic",
  ru: "cyrillic",
  uk: "cyrillic",
  be: "cyrillic",
  bg: "cyrillic",
  sr: "cyrillic",
  mk: "cyrillic",
  kk: "cyrillic",
  el: "greek",
  he: "hebrew",
  yi: "hebrew",
  zh: "han",
  ja: "kana",
  ko: "hangul",
  hi: "devanagari",
  mr: "devanagari",
  ne: "devanagari",
  th: "thai",
  hy: "armenian",
  ka: "georgian",
}

/** Text without what is not language: links, emails, mentions, emoji, digits, punctuation. */
const languageText = (text: string): string =>
  text
    .replace(/https?:\/\/\S+|www\.\S+/gi, " ")
    .replace(/\S+@\S+\.\S+/g, " ")
    .replace(/[@#]\w+/g, " ")
    .replace(/[\p{Extended_Pictographic}\p{N}\p{P}\p{S}]/gu, " ")

/** The writing systems that make up the text, most letters first. */
export const scriptsOf = (text: string): Script[] => {
  const counts = new Map<Script, number>()
  for (const char of languageText(text)) {
    if (/\s/.test(char)) continue
    // Japanese mixes kanji with kana: kana decides.
    for (const [script, pattern] of SCRIPTS) {
      if (pattern.test(char)) {
        counts.set(script, (counts.get(script) ?? 0) + 1)
        break
      }
    }
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([script]) => script)
}

/** The fallback: the text's main script is not the reader's language's script. Japanese with kanji counts as kana. */
export const differsByScript = (text: string, target: string): boolean => {
  const scripts = scriptsOf(text)
  const main = scripts.includes("kana") ? "kana" : scripts[0]
  if (!main) return false
  const expected = LANGUAGE_SCRIPT[target.split("-")[0]!.toLowerCase()] ?? "latin"
  return main !== expected
}

type DetectorLike = { detect(text: string): Promise<readonly { detectedLanguage?: string; confidence: number }[]> }
type DetectorFactory = { create(): Promise<DetectorLike>; availability?(): Promise<string> }

/** Whether a message's text is in another language than `target`. */
export type LanguageCheck = (text: string, target: string) => Promise<boolean>

/**
 * The page's check: the browser's detector when it has one ready (Chrome),
 * else the script fallback. A detection under 0.5 confidence counts as not
 * known, and so as the reader's language.
 */
export const pageLanguageCheck = (scope: { LanguageDetector?: DetectorFactory } = globalThis as never): LanguageCheck => {
  const factory = scope.LanguageDetector
  let detector: Promise<DetectorLike | undefined> | undefined
  const ready = (): Promise<DetectorLike | undefined> =>
    (detector ??= (async () => {
      if (!factory) return undefined
      try {
        if (factory.availability && (await factory.availability()) !== "available") return undefined
        return await factory.create()
      } catch {
        return undefined
      }
    })())
  return async (text, target) => {
    const plain = languageText(text).trim()
    if (plain.length === 0) return false
    const browser = await ready()
    if (!browser) return differsByScript(text, target)
    try {
      const [best] = await browser.detect(plain)
      if (!best?.detectedLanguage || best.confidence < 0.5 || best.detectedLanguage === "und") return differsByScript(text, target)
      const detected = best.detectedLanguage.split("-")[0]!.toLowerCase()
      return detected !== target.split("-")[0]!.toLowerCase()
    } catch {
      return differsByScript(text, target)
    }
  }
}

let shared: LanguageCheck | undefined
/** One check for the page, so every chat shares one browser detector. */
export const sharedLanguageCheck = (): LanguageCheck => (shared ??= pageLanguageCheck())
