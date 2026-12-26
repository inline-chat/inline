/**
 * Hover looks are for devices that hover. After a tap a touch browser leaves
 * `:hover` on what was tapped, so a button or a row would stay highlighted
 * until the next tap. Every `:hover` rule StyleX writes goes behind
 * `@media (hover: hover)` here, in one place, so a style says `":hover"` and
 * nothing more. (Written in the style, the media query would also rank the
 * hover above `:active`.)
 *
 * Given to Lightning CSS, which StyleX runs over its stylesheet in
 * development and in the build (`vite.config.ts`).
 */

type Selector = readonly { readonly type: string; readonly kind?: string }[]
type StyleRule = { readonly type: "style"; readonly value: { readonly selectors: readonly Selector[]; readonly loc: object } }

const hovers = (rule: StyleRule): boolean =>
  rule.value.selectors.some((selector) => selector.some((part) => part.type === "pseudo-class" && part.kind === "hover"))

const canHover = {
  mediaQueries: [
    { mediaType: "all", condition: { type: "feature", value: { type: "plain", name: "hover", value: { type: "ident", value: "hover" } } } },
  ],
}

/** Lightning CSS writes what a rule leaves out as null, and will not read that back. */
const readable = (rule: StyleRule): StyleRule => JSON.parse(JSON.stringify(rule, (_key, value) => value ?? undefined))

/** What a visitor gives back is visited next: the rule just wrapped comes by a second time. */
let wrapped = false

export const hoverRules = {
  Rule: {
    style: (rule: StyleRule) => {
      if (!hovers(rule)) return undefined
      wrapped = !wrapped
      return wrapped ? { type: "media", value: { loc: rule.value.loc, query: canHover, rules: [readable(rule)] } } : undefined
    },
  },
}
