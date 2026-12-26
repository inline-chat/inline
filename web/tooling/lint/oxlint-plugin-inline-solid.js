/**
 * `stylex-attrs-calls`: a call in the arguments of `stylex.attrs(...)` (an
 * accessor, a memo, a dynamic style) goes through `sx(...)` from
 * `@inline/ui/solid`. StyleX's compiler evaluates those arguments ahead of
 * time and throws on some calls, and its runtime loses dynamic styles.
 */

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
