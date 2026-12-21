// Format specifiers and plural categories, used to validate translations.

const SPECIFIER =
  /%#@([A-Za-z0-9_]+)@|%(?:(\d+)\$)?[-+ 0#']*\d*(?:\.\d+)?(hh|h|ll|l|q|L|z|t|j)?([@dDuUxXoOfeEgGcCsSpaAi%])/g

export type ArgKind = "object" | "int" | "double" | "char" | "cstring" | "pointer"

export type ParsedFormat = {
  /** Argument kind by 1-based position. */
  args: Map<number, ArgKind>
  /** `%#@name@` substitution tokens, in order. */
  tokens: string[]
  error?: string
}

export function kindOf(conversion: string): ArgKind {
  switch (conversion) {
    case "@":
      return "object"
    case "d":
    case "D":
    case "i":
    case "u":
    case "U":
    case "x":
    case "X":
    case "o":
    case "O":
      return "int"
    case "f":
    case "e":
    case "E":
    case "g":
    case "G":
    case "a":
    case "A":
      return "double"
    case "c":
    case "C":
      return "char"
    case "s":
    case "S":
      return "cstring"
    default:
      return "pointer"
  }
}

/** Parses specifiers the way Foundation numbers them: implicit ones count up from 1. */
export function parseFormat(text: string): ParsedFormat {
  const args = new Map<number, ArgKind>()
  const tokens: string[] = []
  let next = 1
  for (const match of text.matchAll(SPECIFIER)) {
    if (match[1]) {
      tokens.push(match[1])
      continue
    }
    if (match[4] === "%") continue
    const position = match[2] ? Number(match[2]) : next++
    const kind = kindOf(match[4]!)
    const existing = args.get(position)
    if (existing && existing !== kind) return { args, tokens, error: `argument ${position} used as ${existing} and ${kind}` }
    args.set(position, kind)
  }
  return { args, tokens }
}

export function describe(args: Map<number, ArgKind>): string {
  return [...args.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([position, kind]) => `${position}:${kind}`)
    .join(", ")
}

export function intPositions(text: string): number[] {
  return [...parseFormat(text).args.entries()].filter(([, kind]) => kind === "int").map(([position]) => position)
}

/** CLDR cardinal categories a language must provide. "zero" is always allowed on top (Xcode supports it). */
export function pluralCategories(language: string): string[] {
  return new Intl.PluralRules(language).resolvedOptions().pluralCategories as string[]
}

/**
 * Checks a translated string against the source's arguments.
 * `omittable` positions may be missing (a plural form like "one message" can drop its number).
 */
export function compareArgs(source: ParsedFormat, target: ParsedFormat, omittable: number[] = []): string | undefined {
  if (target.error) return target.error
  for (const [position, kind] of target.args) {
    const expected = source.args.get(position)
    if (!expected) return `has argument ${position} (${kind}) that the source does not have`
    if (expected !== kind) return `argument ${position} is ${kind} but the source has ${expected}`
  }
  for (const [position, kind] of source.args) {
    if (target.args.has(position) || omittable.includes(position)) continue
    return `drops argument ${position} (${kind})`
  }
  return undefined
}
