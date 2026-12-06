/**
 * Back from Google or Apple, the address carries a single-use ticket and the
 * challenge it is bound to (`@inline/auth` `parseProviderReturn`). Boot takes
 * the query off the address bar before the sign-in chunk loads, so the ticket is
 * not left in the address, history or a screenshot while it loads, and keeps
 * the full URL for the sign-in model. Every hand-off, success or error, has a
 * `code_challenge`; a URL without one is left alone.
 */
type AddressBar = {
  readonly location: { readonly href: string }
  readonly history: Pick<History, "state" | "replaceState">
}

export const takeProviderReturn = (window: AddressBar): string | null => {
  const full = window.location.href
  const url = new URL(full)
  if (!url.searchParams.has("code_challenge")) return null
  // The server returns to an exact allow-listed URL, so the whole query is the hand-off.
  window.history.replaceState(window.history.state, "", url.pathname)
  return full
}
