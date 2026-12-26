/**
 * What the demo's server says for a translation. It knows no languages: a few
 * lines of the team's are translated by hand, any other text comes back with
 * the language it was asked for in front, so it can be told from the original.
 */
const BY_HAND: Record<string, Record<string, string>> = {
  en: { "أمي تقول إن من اختارها عنده ذوق رفيع": "My mother says whoever chose them has very good taste" },
}

export const demoTranslation = (text: string, language: string): string => {
  const key = language.toLowerCase().split("-")[0]!
  return BY_HAND[key]?.[text] ?? `[${language}] ${text}`
}
