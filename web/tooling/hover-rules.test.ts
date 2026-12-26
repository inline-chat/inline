import { createRequire } from "node:module"
import { describe, expect, it } from "vitest"
import { hoverRules } from "./hover-rules"

// The one StyleX runs.
const { transform } = createRequire(createRequire(import.meta.url).resolve("@stylexjs/unplugin"))("lightningcss") as {
  transform(options: object): { code: Uint8Array }
}
const css = (code: string) =>
  new TextDecoder().decode(transform({ filename: "stylex.css", code: new TextEncoder().encode(code), minify: true, visitor: hoverRules }).code)

describe("hover rules", () => {
  it.each([
    "color:color-mix(in srgb,var(--x),transparent)",
    "background-color:rgba(255,255,255,.28)",
    "text-decoration:underline",
    "transform:scale(1.1)",
    "--row-close:inline-flex",
    "border-color:light-dark(#fff,var(--y,#000))",
  ])("keep what the rule says (%s)", (value) => {
    expect(css(`.b:hover{${value}}`)).toBe(`@media (hover:hover){${css(`.b{${value}}`).replace(".b", ".b:hover")}}`)
  })

  it("apply only where the device hovers, in their place in the layers", () => {
    expect(css("@layer p2{.a.a{color:red}} @layer p3{.b.b:hover{color:var(--x)} .c.c:active{color:blue}}")).toBe(
      "@layer p2{.a.a{color:red}}@layer p3{@media (hover:hover){.b.b:hover{color:var(--x)}}.c.c:active{color:#00f}}",
    )
  })
})
