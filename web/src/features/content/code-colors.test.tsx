// @vitest-environment happy-dom
/** A code block's syntax colors in the page: when they come, and that the text, its matches and its selection stay. */
import { readCode } from "@inline/chat-ui/code"
import { CodeText } from "@inline/chat-ui/solid"
import type { MessageRow } from "@inline/core-protocol"
import type { ChatID, UserID } from "@inline/ids"
import { mount, type Mounted, update } from "@inline/reactive/solid/testing"
import { createSignal } from "solid-js"
import { afterEach, describe, expect, it, vi } from "vitest"
import { loadLexer } from "./code-colors"
import { createContentEnv } from "./env"
import { MessageContent } from "./MessageContent"

let mounted: Mounted | undefined
afterEach(() => {
  mounted?.unmount()
  mounted = undefined
})

const row = (code: string, out = false): MessageRow => ({
  kind: "message",
  id: "7:m1",
  chatId: "7" as ChatID,
  messageId: "1" as never,
  fromId: "9" as UserID,
  out,
  date: 1,
  text: code,
  blocks: [{ kind: "code", language: "ts", text: { offset: 0, length: code.length } }],
  state: "sent",
})

const show = (code: string, out?: boolean): HTMLElement => {
  const env = createContentEnv({})
  mounted = mount(() => <MessageContent message={row(code, out)} env={env} />)
  return mounted.container
}

const all = (root: ParentNode, selector: string) => [...root.querySelectorAll<HTMLElement>(selector)]
const one = (root: ParentNode, selector: string) => all(root, selector)[0]!

describe("the colors of code", () => {
  // First: the ones after it have the lexer.
  it("is plain until its colors are loaded, then colored, and stays the same text", async () => {
    const code = 'const a = "1" // one\r\n\n  return Type'
    const root = show(code)
    expect(all(root, "pre span")).toEqual([])
    expect(one(root, "pre").textContent).toBe(code)
    await loadLexer()
    const words = (name: string) => all(root, `pre .${name}`).map((span) => span.textContent)
    await vi.waitFor(() => expect(words("accent")).toEqual(["const", "return"]))
    expect([words("quiet"), words("comment"), words("type")]).toEqual([['"1"'], ["// one"], ["Type"]])
    expect(one(root, "pre").textContent).toBe(code)
  })

  it("has its colors in the first frame once they are loaded, and only the quiet ones on the accent", async () => {
    await loadLexer()
    const code = "const a = 1 // one"
    expect(all(show(code), "pre span").map((span) => span.textContent)).toEqual(["const", "1", "// one"])
    mounted!.unmount()
    expect(all(show(code, true), "pre span").map((span) => [span.textContent, span.className])).toEqual([["// one", "commentOutgoing"]])
  })

  it("keeps a find match in one mark, with the colors beside it", async () => {
    await loadLexer()
    const parts = readCode('let ab = "xy"', "ts", [], Infinity).parts
    const [find, setFind] = createSignal<readonly { start: number; end: number }[]>([{ start: 1, end: 11 }])
    mounted = mount(() => (
      <CodeText parts={parts} classNames={{ accent: "accent", quiet: "quiet" }} find={find()} findClass="find" />
    ))
    expect(mounted.container.innerHTML.replace(/<!--.*?-->/g, "")).toBe(
      '<span class="accent">l</span><mark data-kind="find" class="find">et ab = "x</mark><span class="quiet">y"</span>',
    )
    update(() => setFind([]))
    expect(mounted.container.querySelector("mark")).toBeNull()
    expect(mounted.container.textContent).toBe('let ab = "xy"')
  })

  it("that is long gets its colors a piece at a time, not while it is being selected", async () => {
    await loadLexer()
    const code = "const a = 1\n".repeat(2_000)
    const root = show(code)
    document.body.append(root)
    const count = () => all(root, "pre .accent").length
    const first = count()
    expect(first).toBeGreaterThan(100)
    expect(first).toBeLessThan(4_000)
    getSelection()!.selectAllChildren(one(root, "pre code"))
    await new Promise((done) => setTimeout(done, 100))
    expect(count()).toBe(first)
    getSelection()!.removeAllRanges()
    await vi.waitFor(() => expect(count()).toBe(4_000), 5_000)
    expect(one(root, "pre").textContent).toBe(code)
  })

  it("that is long has all its colors in the first frame when it comes back", async () => {
    await loadLexer()
    const code = "const back = 1\n".repeat(1_000)
    const root = show(code)
    const count = (within: HTMLElement) => all(within, "pre .accent").length
    expect(count(root)).toBeLessThan(2_000)
    await vi.waitFor(() => expect(count(root)).toBe(2_000), 5_000)
    mounted!.unmount()
    const again = show(code)
    expect(count(again)).toBe(2_000)
    expect(one(again, "pre").textContent).toBe(code)
  })

  it("while an answer streams, draws only the last lines again", async () => {
    await loadLexer()
    const line = "const a = 1\n"
    const [code, setCode] = createSignal(line.repeat(100))
    const env = createContentEnv({})
    mounted = mount(() => <MessageContent message={row(code())} env={env} />)
    const root = mounted.container
    const before = all(root, "pre .accent")
    update(() => setCode(`${line.repeat(100)}const b`))
    const after = all(root, "pre .accent")
    expect(after).toHaveLength(before.length + 1)
    // Three parts of 32 lines, two spans a line.
    expect(after.slice(0, 192).every((span, index) => span === before[index])).toBe(true)
    expect(one(root, "pre").textContent).toBe(`${line.repeat(100)}const b`)
  })
})
