import stylex from "@stylexjs/unplugin"
import { build, type Rollup } from "vite"
import { describe, expect, it } from "vitest"
import { hoverRules } from "./hover-rules"
import { shortClassNames } from "./short-class-names"

const entry = `
import * as stylex from "@stylexjs/stylex"
import "/page.css"
const styles = stylex.create({
  row: { color: { default: "red", ":hover": "blue" }, opacity: 0.5 },
  on: { opacity: 1 },
})
globalThis.page = [stylex.props(globalThis.row && styles.row, globalThis.on && styles.on), stylex.attrs(styles.row), "x1lliihq is a word here"]
`

/** A page's script and stylesheet, as the app's build writes them. */
const buildPage = async (short: boolean) => {
  const classNames = shortClassNames()
  const result = (await build({
    configFile: false,
    envDir: false,
    logLevel: "silent",
    plugins: [
      {
        name: "page",
        enforce: "pre",
        resolveId: (id) => (id === "/page.js" || id === "/page.css" ? id : undefined),
        load: (id) => (id === "/page.js" ? entry : id === "/page.css" ? "body{margin:0}" : undefined),
      },
      stylex.vite({ dev: false, lightningcssOptions: { visitor: { ...hoverRules, ...(short ? classNames.visitor : {}) } as never } }),
      ...(short ? [classNames.plugin] : []),
    ],
    build: { write: false, minify: false, rolldownOptions: { input: "/page.js" } },
  })) as Rollup.RollupOutput
  const chunk = result.output.find((file) => file.type === "chunk")
  const sheet = result.output.find((file) => file.type === "asset" && file.fileName.endsWith(".css"))
  if (chunk?.type !== "chunk" || sheet?.type !== "asset") throw new Error("no page")
  return { script: chunk.code, css: String(sheet.source), files: [chunk.fileName, sheet.fileName] }
}

const classesOf = (css: string) => [...new Set([...css.matchAll(/\.([a-zA-Z][\w-]*)/g)].map((match) => match[1]!))]

describe("short class names", () => {
  it("the stylesheet and the scripts say the same short names, and nothing else changes", async () => {
    const long = await buildPage(false)
    const short = await buildPage(true)
    const before = classesOf(long.css)
    const after = classesOf(short.css)
    expect(before).toHaveLength(4)
    expect(after).toEqual(["X0", "X1", "X2", "X3"])

    const rename = (text: string) => before.reduce((all, name, index) => all.replaceAll(name, after[index]!), text)
    expect(short.css).toBe(rename(long.css))
    expect(short.script).toBe(rename(long.script))
    // A word that only looks like one is text.
    expect(short.script).toContain("x1lliihq is a word here")
    // A browser that kept the files of a build with other names does not mix them up.
    expect(short.files[0]).not.toBe(long.files[0])
    expect(short.files[1]).not.toBe(long.files[1])
  })
})
