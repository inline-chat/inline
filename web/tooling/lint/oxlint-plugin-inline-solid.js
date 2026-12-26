/**
 * Lint rules for Inline's Solid views (web/docs/views.md). Run by oxlint as
 * a JS plugin (.oxlintrc.json, `inline-solid/*`).
 *
 * - `solid-api`: view files use a short, listed set of Solid's API. A
 *   breaking change in Solid 2.x then reaches only these names, our bindings
 *   (`@inline/reactive/solid`, exempt) and the UI kit. Adding a name is a
 *   decision: record why in web/docs/views.md. `Errored` stays out: views
 *   use `Contained` from the bindings, which also reports the error.
 * - `stylex-attrs-calls`: a call in the arguments of `stylex.attrs(...)`
 *   (an accessor, a memo, a dynamic style) goes through `sx(...)` from
 *   `@inline/ui/solid`. StyleX's compiler throws on some such calls (it
 *   evaluates `stylex.attrs` arguments ahead of time) instead of leaving
 *   them to runtime.
 */

const allowed = {
  "solid-js": new Set([
    // Control flow
    "Show", "For", "Repeat", "Switch", "Match",
    // Small view-local state and derivations
    "createSignal", "createMemo", "createUniqueId", "untrack",
    // Props and children
    "children", "merge", "omit",
    // Stable services (web/docs/views.md, "No heavy context")
    "createContext", "useContext",
    // Types
    "Accessor", "Setter", "Component", "ParentComponent", "VoidComponent", "FlowComponent", "ParentProps",
  ]),
  "@solidjs/web": new Set(["Dynamic", "JSX", "ComponentProps"]),
}
/** Entry points mount the app or a lab page, and give Solid its Trusted Types policy first (src/app/trusted-templates.ts). */
const entryOnly = { "@solidjs/web": new Set(["render", "setTrustedTypesPolicy"]) }
const isEntry = (filename) => /(^|\/)src\/main\.tsx$/.test(filename) || /(^|\/)src\/lab\/[^/]+\/main\.tsx$/.test(filename)

const importedName = (specifier) => specifier.imported?.name ?? specifier.imported?.value

const containsCall = (node) => {
  if (!node || typeof node !== "object") return false
  if (node.type === "CallExpression") return true
  // A function written inline is not called here.
  if (node.type === "ArrowFunctionExpression" || node.type === "FunctionExpression") return false
  for (const key of Object.keys(node)) {
    if (key === "parent" || key === "loc" || key === "range") continue
    const value = node[key]
    if (Array.isArray(value)) {
      if (value.some(containsCall)) return true
    } else if (value && typeof value === "object" && typeof value.type === "string" && containsCall(value)) return true
  }
  return false
}

export default {
  meta: { name: "inline-solid" },
  rules: {
    "solid-api": {
      meta: { type: "problem", docs: { description: "View files use only the listed parts of Solid's API." } },
      create(context) {
        const filename = context.filename ?? context.getFilename?.() ?? ""
        return {
          ImportDeclaration(node) {
            const source = node.source.value
            const names = allowed[source]
            if (!names) return
            for (const specifier of node.specifiers) {
              if (specifier.type !== "ImportSpecifier") {
                context.report({ node: specifier, message: `Import names from "${source}" individually; views use a listed part of it. See web/docs/views.md.` })
                continue
              }
              const name = importedName(specifier)
              if (names.has(name)) continue
              if (isEntry(filename) && entryOnly[source]?.has(name)) continue
              context.report({
                node: specifier,
                message: `"${name}" from "${source}" is not in the views' Solid API list. Use the bindings in @inline/reactive/solid or a view model, or add it to web/tooling/lint/oxlint-plugin-inline-solid.js with a reason in web/docs/views.md.`,
              })
            }
          },
        }
      },
    },
    "stylex-attrs-calls": {
      meta: { type: "problem", docs: { description: "A call in stylex.attrs arguments goes through sx()." } },
      create(context) {
        return {
          CallExpression(node) {
            const callee = node.callee
            if (callee.type !== "MemberExpression" || callee.object.type !== "Identifier" || callee.object.name !== "stylex") return
            const property = callee.property.name ?? callee.property.value
            if (property !== "attrs") return
            if (!node.arguments.some(containsCall)) return
            context.report({
              node,
              message: "An argument here calls a function: use sx(...) from @inline/ui/solid. StyleX's compiler evaluates stylex.attrs arguments ahead of time and throws on some calls.",
            })
          },
        }
      },
    },
  },
}
