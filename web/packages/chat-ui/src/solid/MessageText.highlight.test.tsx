// @vitest-environment happy-dom
import { mount, type Mounted } from "@inline/reactive/solid/testing"
import type { JSX } from "@solidjs/web"
import { createSignal, flush } from "solid-js"
import { afterEach, describe, expect, it } from "vitest"
import { buildTextDocument } from "../text/build"
import { highlightTextDocument } from "../text/highlight"
import type { EntityInput, HighlightRange } from "../text/types"
import { MessageText, type MessageTextClassNames } from "./MessageText"

const e = (type: EntityInput["type"], offset: number, length: number, extra: Partial<EntityInput> = {}): EntityInput =>
  ({ type, offset, length, ...extra }) as EntityInput

/** Mount, copy the rendered DOM, unmount. */
const rendered = (view: () => JSX.Element): HTMLElement => {
  const mounted = mount(view)
  const copy = mounted.container.cloneNode(true) as HTMLElement
  mounted.unmount()
  return copy
}

const text = "see https://example.com now\nnext line\n\nnpm test\n\nlast **bold** words"
const doc = buildTextDocument(text, [e("url", 4, 19), e("pre", 39, 8), e("bold", 54, 8)])

const finds = (root: HTMLElement): string[] =>
  Array.from(root.querySelectorAll('mark[data-kind="find"]'), (node) => node.textContent ?? "")

describe("MessageText with highlighted ranges", () => {
  const ranges: HighlightRange[] = [
    [12, 19], // inside the link
    [24, 32], // across the line break: "now\nnext"
    [43, 47], // inside the code block: "test"
    [59, 65], // across the bold edge: "d** wo"
  ]

  it("marks matches in the default variant", () => {
    const root = rendered(() => <MessageText document={highlightTextDocument(doc, ranges)} classNames={{ find: "f" }} />)
    expect(finds(root)).toEqual(["example", "now\nnext", "test", "d**", " wo"])
    const inLink = root.querySelector('a[data-kind="link"] mark[data-kind="find"]')
    expect(inLink?.textContent).toBe("example")
    expect(root.querySelector('a[data-kind="link"]')?.getAttribute("href")).toBe("https://example.com/")
    expect(root.querySelector('pre[data-kind="codeBlock"] code mark[data-kind="find"]')?.textContent).toBe("test")
    expect(root.querySelector('mark[data-kind="find"] strong[data-mark="bold"]')?.textContent).toBe("d**")
    expect(root.querySelector('mark[data-kind="find"]')?.getAttribute("class")).toBe("f")
    // Distinct from the `highlight` entity.
    expect(root.querySelector('mark[data-mark="highlight"]')).toBeNull()
  })

  it("marks matches in the inline variant, with line breaks as br", () => {
    const root = rendered(() => <MessageText document={highlightTextDocument(doc, ranges)} inline />)
    expect(finds(root)).toEqual(["example", "nownext", "test", "d**", " wo"])
    const acrossLines = root.querySelectorAll('mark[data-kind="find"]')[1]
    expect(acrossLines?.querySelectorAll("br")).toHaveLength(1)
    expect(root.querySelector('code[data-kind="codeBlock"] mark[data-kind="find"]')?.textContent).toBe("test")
    expect(root.querySelector("div, p, pre")).toBeNull()
  })

  it("renders the same markup as before without ranges", () => {
    const plain = rendered(() => <MessageText document={doc} />).innerHTML
    expect(rendered(() => <MessageText document={highlightTextDocument(doc, [])} />).innerHTML).toBe(plain)
    expect(rendered(() => <MessageText document={highlightTextDocument(doc, [[-1, 2], [5, 999]])} />).innerHTML).toBe(plain)
    expect(plain).not.toContain("find")
  })
})

describe("MessageText highlight updates", () => {
  let mounted: Mounted | undefined
  afterEach(() => {
    mounted?.unmount()
    mounted = undefined
  })

  it("updates only the paragraphs whose highlights changed", () => {
    const paragraphs = buildTextDocument("First para\n\nSecond para\n\nThird para")
    // Count paragraph updates: each paragraph's attributes read `classNames.paragraph` once per update.
    let reads = 0
    const classNames: MessageTextClassNames = {}
    Object.defineProperty(classNames, "paragraph", {
      get: () => {
        reads += 1
        return "p"
      },
      enumerable: true,
    })
    const [ranges, setRanges] = createSignal<HighlightRange[]>([[0, 5]])
    mounted = mount(() => <MessageText document={highlightTextDocument(paragraphs, ranges())} classNames={classNames} />)
    const host = mounted.container
    const render = (next: HighlightRange[]) => {
      setRanges(next)
      flush()
    }

    expect(reads).toBe(3)
    const third = host.querySelectorAll("p")[2]

    reads = 0
    render([[0, 5]])
    expect(reads).toBe(0)

    reads = 0
    render([[12, 18]])
    // The first (highlight removed) and second (highlight added) paragraphs only.
    expect(reads).toBe(2)
    expect(host.querySelectorAll("p")[2]).toBe(third)
    expect(Array.from(host.querySelectorAll('mark[data-kind="find"]'), (node) => node.textContent)).toEqual(["Second"])
  })
})
