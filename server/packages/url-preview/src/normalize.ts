import { filterPreviewUrl } from "./filters.js"

const trackingQueryPrefixes = ["utm_"]
const trackingQueryKeys = new Set([
  "fbclid",
  "gclid",
  "gbraid",
  "igshid",
  "mc_cid",
  "mc_eid",
  "msclkid",
  "ref",
  "spm",
  "wbraid",
])

export function normalizePreviewUrl(input: string): string | null {
  const trimmed = trimUrlToken(input)
  if (!trimmed) {
    return null
  }

  const withScheme = trimmed.toLowerCase().startsWith("www.") ? `https://${trimmed}` : trimmed

  try {
    const url = new URL(withScheme)
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      return null
    }
    if (url.username || url.password) {
      return null
    }

    url.hash = ""
    stripTrackingParams(url)

    const filter = filterPreviewUrl(url)
    if (!filter.ok) {
      return null
    }

    return url.toString()
  } catch {
    return null
  }
}

export function normalizeMetadataUrl(url: string | undefined, baseUrl: string): string | null {
  if (!url) {
    return null
  }

  try {
    return normalizePreviewUrl(new URL(url, baseUrl).toString())
  } catch {
    return null
  }
}

/**
 * Takes the quotes, closing punctuation and unmatched closing brackets around an address off it.
 * Walks in from both ends by index and copies once, so a long run of them costs one pass.
 */
export function trimUrlToken(input: string): string {
  const value = input.trim()
  let start = 0
  let end = value.length
  while (start < end && "<(\"'`".includes(value[start]!)) start += 1
  while (end > start && ">\"'`".includes(value[end - 1]!)) end -= 1
  while (end > start && ".,!?;:".includes(value[end - 1]!)) end -= 1

  let unmatched = 0
  for (let index = start; index < end; index += 1) {
    if (value[index] === ")") unmatched += 1
    else if (value[index] === "(") unmatched -= 1
  }
  while (unmatched > 0 && value[end - 1] === ")") {
    end -= 1
    unmatched -= 1
  }

  return value.slice(start, end)
}

function stripTrackingParams(url: URL) {
  deleteSearchParams(url, (key) => {
    const normalizedKey = key.toLowerCase()
    return (
      trackingQueryKeys.has(normalizedKey) ||
      trackingQueryPrefixes.some((prefix) => normalizedKey.startsWith(prefix))
    )
  })
}

/** Writes the query once. `searchParams.delete` writes the whole address again for every key. */
export function deleteSearchParams(url: URL, shouldDelete: (key: string) => boolean) {
  const params = Array.from(url.searchParams)
  const kept = params.filter(([key]) => !shouldDelete(key))
  if (kept.length < params.length) {
    url.search = new URLSearchParams(kept).toString()
  }
}
