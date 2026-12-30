/** When a signed media link stops working, as far as the link itself says. */

/** The time (ms since the epoch) in a storage link (`X-Amz-Date` and `X-Amz-Expires`) or one of the server's own (`exp`, in seconds). */
export const linkExpiresAt = (link: string): number | undefined => {
  let query: URLSearchParams
  try {
    query = new URL(link).searchParams
  } catch {
    return undefined
  }
  const signed = /^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/.exec(query.get("X-Amz-Date") ?? "")
  const at = signed
    ? Date.UTC(Number(signed[1]), Number(signed[2]) - 1, Number(signed[3]), Number(signed[4]), Number(signed[5]), Number(signed[6])) +
      Number(query.get("X-Amz-Expires") || Number.NaN) * 1000
    : Number(query.get("exp") || Number.NaN) * 1000
  return Number.isFinite(at) ? at : undefined
}
