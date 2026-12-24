/**
 * The path as the router matches it: up to a `;`, decoded, with single slashes
 * and none at the end, in lower case. Compare it with lower-case names.
 */
export const routedPath = (path: string): string => {
  try {
    return decodeURI(path.split(";", 1)[0]!.replace(/\/{2,}/g, "/")).replace(/(?<=.)\/$/, "").toLowerCase()
  } catch {
    return path
  }
}
