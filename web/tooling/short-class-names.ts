/**
 * Short class names in the production build. StyleX names a
 * class by a hash of its rule (`x1lliihq`): letters that do not compress,
 * written once in the stylesheet and again in every style object and template
 * that has it. The build renames them by their place in the stylesheet
 * (`X2f`), in the stylesheet and in the scripts alike: 5.2 kB less JavaScript
 * and 4.7 kB less CSS before the first paint (gzip, 26 December 2026).
 *
 * The stylesheet is the list: only a class it has is renamed, and what the
 * scripts say that is not one of them stays as it is. StyleX's names have no
 * capital letters, so a new name is never an old one.
 *
 * A name means something only within its build. That is enough: a page never
 * runs scripts of one build with the stylesheet of another (every file is
 * named by its content, and both are renamed before they get their name).
 *
 * Two parts, for `vite.config.ts`: `visitor` for Lightning CSS, which StyleX
 * runs over its stylesheet, and `plugin` for the scripts. Development keeps
 * StyleX's names.
 */

import type { Plugin } from "vite"

type ClassSelector = { readonly type: "class"; readonly name: string }

/** StyleX's plugin: writes the stylesheet from the rules it has collected. */
type StylexPlugin = { readonly name: string; readonly __stylexCollectCss?: () => string }

export const shortClassNames = () => {
  let stylex: StylexPlugin | undefined
  const names = new Map<string, string>()

  /** The new name of a class of the stylesheet; one it gave itself stays (Lightning CSS visits what a visitor gives back). */
  const rename = (name: string): string => {
    if (name.startsWith("X")) return name
    const known = names.get(name)
    if (known) return known
    const next = `X${names.size.toString(36)}`
    names.set(name, next)
    return next
  }

  const visitor = {
    Selector: (selector: readonly { readonly type: string }[]) =>
      stylex ? selector.map((part) => (part.type === "class" ? { ...part, name: rename((part as ClassSelector).name) } : part)) : undefined,
  }

  const renameIn = (code: string): string => code.replace(/(?<![\w-])x[\w-]+/g, (word) => names.get(word) ?? word)

  const plugin = {
    name: "inline-short-class-names",
    apply: "build",
    configResolved(config) {
      stylex = (config.plugins as readonly StylexPlugin[]).find((each) => each.__stylexCollectCss)
      if (!stylex) throw new Error("short class names: StyleX's plugin no longer says what its stylesheet is (__stylexCollectCss)")
    },
    buildStart: () => names.clear(),
    // Every module is compiled now, and no script is written yet.
    renderStart: () => void stylex?.__stylexCollectCss?.(),
    renderChunk: (code) => ({ code: renameIn(code), map: null }),
  } satisfies Plugin

  return { visitor, plugin }
}
