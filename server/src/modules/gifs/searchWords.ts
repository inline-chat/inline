/** Lowercase words without accents or punctuation, so "Café!" is found by "cafe". */
export function searchWords(text: string): string[] {
  return text.normalize("NFKD").replace(/\p{M}+/gu, "").toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []
}
