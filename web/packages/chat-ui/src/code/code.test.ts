import { describe, expect, it } from "vitest"
import { type CodeLanguage, codeLanguage, isColorable } from "./languages"
import { type CodeSpan, type CodeTone, lexers, Spans } from "./lexer"
import { readCode, type ReadPart } from "./parts"

const read = (code: string, language: CodeLanguage, before: readonly ReadPart[] = []) => readCode(code, language, before, Infinity).parts
/** The whole code's spans. */
const spansOf = (parts: readonly ReadPart[]): CodeSpan[] =>
  parts.flatMap((part) => part.spans.map((span) => ({ ...span, start: span.start + part.start, end: span.end + part.start })))

/** What has a tone, a string for each span. */
const toned = (code: string, language: CodeLanguage, tone: CodeTone): string[] =>
  spansOf(read(code, language)).filter((span) => span.tone === tone).map((span) => code.slice(span.start, span.end))

describe("what is colored", () => {
  it("is what the Mac colors: its names for languages, and its limits", () => {
    expect([" Swift6 ", "JSX", "zsh", "yml", "golang", "sql", undefined].map(codeLanguage)).toEqual(["swift", "js", "bash", "yaml", "go", undefined, undefined])
    expect(isColorable("x".repeat(100_000))).toBe(true)
    expect(isColorable("x".repeat(100_001))).toBe(false)
    expect(isColorable("\n".repeat(4_999))).toBe(true)
    expect(isColorable("\n".repeat(5_000))).toBe(false)
  })

  it("Swift", () => {
    const code = 'let globe = "🌍 \\(name.count) left"\nstruct Demo: View { /* a /* b */ c */ var MAX_SIZE = 12 }\nfunc move(for key: Int) { Text(#"a"b"#) }'
    expect(toned(code, "swift", "accent")).toEqual(["let", "struct", "var MAX_SIZE", "12", "func", "for"])
    expect(toned(code, "swift", "type")).toEqual(["Demo", "View", "Int"])
    expect(toned(code, "swift", "comment")).toEqual(["/* a /* b */ c */"])
    expect(toned(code, "swift", "quiet").slice(0, 2)).toEqual(['"🌍 \\(', ') left"'])
    expect(toned('let a = """\n  let b "x"\n  """\nlet c', "swift", "accent")).toEqual(["let", "let"])
  })

  it("TypeScript: templates with code in them, regular expressions, and words that are names elsewhere", () => {
    const code = "import type { A } from \"a\"\nconst b = `x ${c.map((d) => { return `${d}` })} y`\nconst r = /[/\"]+/g, half = n / 2 / 3\nconst o = { type: 1, from: 2 }; o.default()"
    expect(toned(code, "ts", "accent")).toEqual(["import type", "from", "const", "return", "const", "2", "3", "const", "1", "2"])
    expect(toned(code, "ts", "quiet")).toContain('/[/"]+/g,')
    expect(toned("`a\nb ${c}\nd` + e", "ts", "quiet")).toEqual(["`a", "b ${", "}", "d`"])
    expect(toned("if (a < b) c(d <e)", "js", "type")).toEqual([])
  })

  it("JSX: tags, and text with an apostrophe", () => {
    const code = "return (\n  <Row title=\"a\" onTap={() => go(1)}>\n    Don't return <b>now</b> {if_}\n  </Row>\n)\nconst done = true"
    expect(toned(code, "tsx", "type")).toEqual(["Row", "b", "b", "Row"])
    expect(toned(code, "tsx", "accent")).toEqual(["return", "1", "const", "true"])
  })

  it("Python", () => {
    const code = "@cache\ndef go(self, x: int) -> Path:\n    \"\"\"def in\n    words\"\"\"\n    return f'a{x}' if x is not None else 0x1F  # why"
    expect(toned(code, "python", "accent")).toEqual(["def", "return", "if", "is not None else 0x1F"])
    expect(toned(code, "python", "comment")).toEqual(["# why"])
    expect(toned(code, "python", "type")).toEqual(["Path"])
  })

  it("the shell: options, here-documents, and quotes over lines", () => {
    const code = "for f in *.txt; do cat -n \"$f # $(wc -l \"$f\")\" # note\ndone\ncat <<'EOF' > a\nif then\nEOF\nif true; then echo if; fi"
    expect(toned(code, "bash", "accent")).toEqual(["for", "in", "do", "-n", "-l", "done", "if", "then", "fi"])
    expect(toned(code, "bash", "comment")).toEqual(["# note"])
    expect(toned("echo 'a\nif b' c\nfi", "bash", "accent")).toEqual(["fi"])
  })

  it("HTML, CSS, JSON and YAML", () => {
    const html = '<!-- a\nb --><p class="x\ny">if</p><script>let a = "<p>"</script><br/>'
    expect(toned(html, "html", "type")).toEqual(["p", "p", "script", "script", "br"])
    expect(toned(html, "html", "comment")).toEqual(["<!-- a", "b -->"])
    const css = "@media (width > 600px) {\n  a.b { color: #fff; margin: 1.5rem } /* c */\n}\nh1 { top: 0 }"
    expect(toned(css, "css", "type")).toEqual(["px", "a", "rem", "h1"])
    expect(toned(css, "css", "accent")).toEqual(["@media", "600", "1.5", "0"])
    expect(toned('{ "a": [1, true, null] }', "json", "accent")).toEqual(["1", "true", "null"])
    const yaml = "on: # when\n  push: { branches: [main] }\nrun: |\n  if: 1\n\n  # not a comment\nport: 80\nurl: http://a.b\nname: 'it''s\n  here'\nyes: no"
    expect(toned(yaml, "yaml", "accent")).toEqual(["80", "no"])
    expect(toned(yaml, "yaml", "comment")).toEqual(["# when"])
    expect(toned(yaml, "yaml", "quiet")).toContain(": http://a.b")
  })

  it("the rest of the code, behind what only looks like the start of something longer", () => {
    // A here-string and a shift, not a here-document.
    expect(toned('read -r a <<< "$line"\nif true; then x; fi', "bash", "accent")).toEqual(["-r", "if", "then", "fi"])
    expect(toned("x=$((1 << 20))\nif true; then x; fi", "bash", "accent")).toEqual(["if", "then", "fi"])
    // The next key of a list's item, as far in as the one with the block text.
    expect(toned("- run: |\n    npm ci\n  port: 80", "yaml", "accent")).toEqual(["80"])
    expect(toned("- |\n  a: 1\n- 2", "yaml", "accent")).toEqual(["2"])
    // A function's type, not a tag.
    expect(toned("interface A { get: <T>(key: string) => T }\nconst a = 1", "tsx", "accent")).toEqual(["interface", "const", "1"])
    expect(toned("return <b>(why)</b>", "tsx", "type")).toEqual(["b", "b"])
    expect(toned("a { background: url(//x.y/z.png); top: 0 }", "css", "comment")).toEqual([])
  })

  it("Go and Rust", () => {
    const go = "type A struct { n int }\nfunc (a *A) Go() { fmt.Println(`x\ny`, 'c', NewA()) }"
    expect(toned(go, "go", "accent")).toEqual(["type", "struct", "func"])
    expect(toned(go, "go", "type")).toEqual(["A", "int", "A"])
    const rust = "fn a<'a>(s: &'a str) -> char { r#\"x\"\ny\"#; 'c' }"
    expect(toned(rust, "rust", "accent")).toEqual(["fn"])
    expect(toned(rust, "rust", "type")).toEqual(["str", "char"])
    expect(toned(rust, "rust", "quiet")).toContain("y\"#; 'c' }")
  })
})

/** The same numbers for a seed (mulberry32). */
const random = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}

const pieces = [
  ..."\"'`#/\\*<>{}()[]:;,.-=$@!&|~ \n\r\t0aZ_é",
  "\n", "\n", "\n  ", "/*", "*/", "//", "<!--", "-->", '"""', "'''", "${", "\\(", "$(", "<<EOF\n", "\nEOF\n", "<<-'a b'", '#"', '"#', 'r##"', "<div ", "</", "/>", "<script>", "</script>",
  "@media", "|\n", ">-\n", "- ", "key: ", "const ", "return ", "in ", "for ", "func ", "Type", "MAX_A", "1.5e3px", "0xFF", "سلام", "🌍", "e\u0301", "\ud83d", "\u2028", "\0", "x".repeat(70),
]
const languages = Object.keys(lexers) as CodeLanguage[]

describe("any text", () => {
  it("comes back character for character, with spans in order that touch no other's characters", () => {
    for (let seed = 0; seed < 2_400; seed++) {
      const next = random(seed)
      const language = languages[seed % languages.length]!
      const code = Array.from({ length: Math.floor(next() ** 2 * 400) }, () => pieces[Math.floor(next() * pieces.length)]).join("")
      const parts = read(code, language)
      expect(parts.map((part) => part.text).join("")).toBe(code)
      for (const part of parts) {
        let end = 0
        for (const span of part.spans) {
          if (!(span.start >= end && span.end > span.start && span.end <= part.text.length)) throw new Error(`${language}, seed ${seed}: ${JSON.stringify(part)}`)
          end = span.end
        }
      }
    }
  })

  it("that arrives in pieces ends with the colors it has when read at once, and its finished parts stay the same objects", () => {
    for (let seed = 0; seed < 600; seed++) {
      const next = random(seed + 10_000)
      const language = languages[seed % languages.length]!
      const all = Array.from({ length: 300 }, () => pieces[Math.floor(next() * pieces.length)]).join("")
      let parts: readonly ReadPart[] = []
      let code = ""
      while (code.length < all.length) {
        code = all.slice(0, code.length + 1 + Math.floor(next() * 90))
        const now = read(code, language, parts)
        parts.slice(0, -1).forEach((part, index) => expect(now[index]).toBe(part))
        parts = now
      }
      expect(parts).toEqual(read(all, language))
      // An edit in the middle: what is before it holds.
      const at = Math.floor(next() * all.length)
      const edited = `${all.slice(0, at)}"/*${all.slice(at + 3)}`
      expect(read(edited, language, parts)).toEqual(read(edited, language))
    }
  })

  it("reads a long text over several goes", () => {
    const code = "const a = 1 // one\n".repeat(1_000)
    let read = readCode(code, "ts", [], 4_000)
    const colored = read.parts.filter((part) => part.spans.length > 0).length
    expect(colored).toBeGreaterThan(0)
    expect(colored).toBeLessThan(read.parts.length / 2)
    expect(read.parts.map((part) => part.text).join("")).toBe(code)
    let goes = 1
    while (!read.complete) {
      const before = read
      read = readCode(code, "ts", read.parts, 4_000)
      goes++
      // The others stay the same objects, plain or not.
      expect(read.parts.filter((part, index) => part !== before.parts[index]).length).toBeLessThanOrEqual(colored)
    }
    expect(goes).toBeLessThanOrEqual(5)
    expect(read).toEqual(readCode(code, "ts", [], Infinity))
  })

  it("is read in a time that grows with its length, whatever it repeats", { timeout: 60_000 }, () => {
    const slow: string[] = []
    for (const language of languages) {
      if (language === "ts" || language === "js") continue
      for (const piece of [..."\"'`/<{(:@#& ", "/*", "/[", "<a", "<A ", "<a b={", "${", "$(", "${x", "\\(", '"\\(', "|+", "<<a ", "&-", "<script", "get  ", "a #", "a:", "1.", 'r#"']) {
        // Were each character to look through the rest of the line, this one would take many seconds.
        const line = piece.repeat(Math.floor(60_000 / piece.length))
        const start = performance.now()
        lexers[language](line, "", new Spans())
        if (performance.now() - start > 1_000) slow.push(`${language} ${JSON.stringify(piece)}`)
      }
    }
    expect(slow).toEqual([])
  })
})
