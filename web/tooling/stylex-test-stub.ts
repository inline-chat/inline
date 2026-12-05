/**
 * StyleX for the app's Vitest runs, which do not run the StyleX compiler
 * (its runtime `create` throws when it was not compiled away). Each style
 * becomes its own name, so a test can read `class` for the styles an
 * element has: `stylex.create({ rowActive: {...} })` and an active row's
 * class contains "rowActive". Tokens resolve to `var(--token)`.
 */
type Named = { readonly name: string }
const named = (value: unknown): value is Named => typeof value === "object" && value !== null && "name" in value

export const create = (styles: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(styles).map(([name, value]) => [name, typeof value === "function" ? () => ({ name }) : { name }]))

export const attrs = (...styles: unknown[]): { class?: string } => {
  const names = styles.flat(Number.POSITIVE_INFINITY).filter(named).map((style) => style.name)
  return names.length > 0 ? { class: names.join(" ") } : {}
}

export const props = (...styles: unknown[]): { className?: string } => {
  const { class: className } = attrs(...styles)
  return className === undefined ? {} : { className }
}

const token: object = new Proxy(() => token, {
  get: (_target, key) => (key === Symbol.toPrimitive ? () => "var(--token)" : token),
  apply: () => token,
})

export const defineVars = () => token
export const defineConsts = () => token
export const keyframes = () => "keyframes"
export const createTheme = () => ({})
export const firstThatWorks = (...values: unknown[]) => values[0]
