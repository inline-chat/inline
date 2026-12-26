/** What is left of a signature's time when a new one is taken over: a day, so that an open app never shows one that ran out. */
const RENEW_BEFORE_SECONDS = 24 * 60 * 60

/** The address without its signature, and when that runs out. */
const readSigned = (address: string) => {
  let url: URL
  try {
    url = new URL(address)
  } catch {
    return undefined
  }
  const expires = Number(url.searchParams.get("exp"))
  if (!url.searchParams.has("sig") || !(expires > 0)) return undefined
  url.searchParams.delete("exp")
  url.searchParams.delete("sig")
  return { file: url.href, expires }
}

/**
 * The address to keep for a file: the server signs one anew in every answer
 * (`server/src/modules/files/path.ts`), so it differs from the last though the
 * file is the same. To the browser it would be another picture: downloaded
 * again, and blank until then in a row that is drawn anew.
 */
export const settledAddress = (stored: string | undefined, incoming: string | undefined, now = Date.now()) => {
  if (!stored || !incoming || stored === incoming) return incoming
  const before = readSigned(stored)
  if (!before || before.expires - now / 1_000 <= RENEW_BEFORE_SECONDS) return incoming
  return before.file === readSigned(incoming)?.file ? stored : incoming
}
