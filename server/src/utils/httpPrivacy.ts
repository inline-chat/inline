/** These links authorize a payment or portal session through their path alone. */
export const isHostedBillingUrl = (url: string) =>
  /^https?:\/\/(?:[^/?#@\s]*@)?(?:checkout|billing|invoice|pay|buy)\.stripe\.com\.?(?::\d+)?(?:[/?#]|$)/i.test(url)

/** Keep credentials out of diagnostics without changing the URL used for routing. */
export const redactCredentialPath = (path: string): string => path
  .replace(/\b(?:(?:cs|rk|sk)_(?:test|live)_|whsec_)[a-zA-Z0-9_-]+/g, "<redacted>")
  .replace(/(\/v1\/)[^/\s?#]+(?=\/)/gi, "$1<redacted>")
  .replace(/\/bot(?!-api-reference(?:\/|$))[^/\s?#]+(?=\/|$)/gi, "/bot<redacted>")

/** These APIs can return credentials or private content, including on GET/error paths. */
export const requiresPrivateResponse = (path: string): boolean =>
  /^\/_internal\/grid-transcription(?:\/|$)/i.test(path) ||
  /^\/v1(?:\/|$)/i.test(path) ||
  (/^\/bot(?:[^/]*)(?:\/|$)/i.test(path) && !/^\/bot-api-reference(?:\/|$)/i.test(path))
