import { fromMarkdown } from "mdast-util-from-markdown"

type MarkdownNode = { type: string; url?: string; identifier?: string; children?: MarkdownNode[] }

/** Parsing these takes seconds: one line with a great many nested lists or quotes. */
const DEEPLY_NESTED_LINE = /^(?:[ \t]*(?:[-*+>]|\d{1,9}[.)])){10}.*$/gm

/** Every "]" without a partner is looked for through the whole text, so a great many take seconds too. */
const MAX_CLOSING_BRACKETS = 2000

/**
 * People a Markdown message mentions by link, `[@Sam](inline://user?id=42)`.
 * Uses the server's Markdown parser, so lists, quotes and code read the same.
 * Bold and italic are off: links don't depend on them, and unpaired marks are slow.
 */
export function linkedUserIds(markdown: string): bigint[] {
  if (!/in(?:line)?:\/\/user/i.test(markdown)) return []
  if (markdown.split("]").length > MAX_CLOSING_BRACKETS) return []
  const links: MarkdownNode[] = []
  // `[@Sam][1]` takes its destination from a `[1]: …` line; the first such line counts.
  const definitions = new Map<string, string>()
  const visit = (node: MarkdownNode): void => {
    if (node.type === "definition" && !definitions.has(node.identifier!)) definitions.set(node.identifier!, node.url!)
    if ((node.type === "link" || node.type === "linkReference") && node.children?.length) links.push(node)
    node.children?.forEach(visit)
  }
  visit(fromMarkdown(markdown.replace(DEEPLY_NESTED_LINE, ""), { extensions: [{ disable: { null: ["attention"] } }] }))
  const ids = links.map((link) => userIdOf(link.url ?? definitions.get(link.identifier!) ?? ""))
  return [...new Set(ids.filter((id) => id != null))]
}

/** The forms the server accepts: `?id=`, `?user_id=` and `/42`. */
function userIdOf(destination: string): bigint | null {
  if (!/^in(?:line)?:\/\/user[/?]/i.test(destination) || !URL.canParse(destination)) return null
  const url = new URL(destination)
  const value = url.searchParams.get("id") ?? url.searchParams.get("user_id") ?? url.pathname.replace(/^\/+/, "")
  return /^\d{1,15}$/.test(value) && BigInt(value) > 0n ? BigInt(value) : null
}
