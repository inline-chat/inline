// @vitest-environment happy-dom
import { mount } from "@inline/reactive/solid/testing"
import { describe, expect, it } from "vitest"
import { buildTextDocument } from "../text/build"
import type { EntityInput } from "../text/types"
import { MessageText, type MessageTextProps } from "./MessageText"

// One document with every node kind: paragraph with a line break, mention,
// web link, bot command, marks, code block, quote, display math, thread
// reference, inline math.
const text = "Hi @ada see https://example.com and /help\nsecond line **b**\n\nconst x = 1\n\n> quoted line\n\n$$E=mc^2$$\n\nend #t math x^2 z"
const entities = [
  { type: "mention", offset: 3, length: 4, userId: "7" },
  { type: "url", offset: 12, length: 19 },
  { type: "botCommand", offset: 36, length: 5 },
  { type: "bold", offset: 54, length: 5 },
  { type: "italic", offset: 42, length: 6 },
  { type: "pre", offset: 61, length: 11, language: "ts" },
  { type: "blockquote", offset: 74, length: 13 },
  { type: "math", offset: 89, length: 10, display: true },
  { type: "thread", offset: 105, length: 2, chatId: "9" },
  { type: "math", offset: 113, length: 3 },
  { type: "underline", offset: 117, length: 1 },
] as unknown as EntityInput[]
const doc = buildTextDocument(text, entities)
const classNames = { root: "r", paragraph: "p", bold: "b", link: "l" }

/** Mount, copy the rendered DOM, unmount. */
const rendered = (props: Partial<MessageTextProps> & { document?: MessageTextProps["document"] } = {}): HTMLElement => {
  const mounted = mount(() => <MessageText document={doc} classNames={classNames} {...props} />)
  const copy = mounted.container.cloneNode(true) as HTMLElement
  mounted.unmount()
  return copy
}

const parse = (html: string): HTMLElement => new DOMParser().parseFromString(`<body>${html}</body>`, "text/html").body

const escape = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;")

/**
 * Markup with attributes sorted, adjacent text merged and comments (the
 * renderer's insertion markers) dropped: equal for the same DOM tree however
 * it was built.
 */
const canonical = (node: Node): string => {
  let out = ""
  let text = ""
  for (const child of Array.from(node.childNodes)) {
    if (child.nodeType === 3) {
      text += child.textContent ?? ""
      continue
    }
    if (child.nodeType !== 1) continue
    out += escape(text)
    text = ""
    const element = child as Element
    const tag = element.tagName.toLowerCase()
    const attributes = Array.from(element.attributes, (attribute) => `${attribute.name}="${escape(attribute.value)}"`).sort()
    out += `<${[tag, ...attributes].join(" ")}>${canonical(element)}</${tag}>`
  }
  return out + escape(text)
}

/** The default output, captured before the inline variant was added. */
const baseline = "<div class=\"r\" data-kind=\"messageText\" dir=\"ltr\"><p class=\"p\" data-kind=\"paragraph\" dir=\"ltr\">Hi <span data-kind=\"mention\" data-mention=\"user\" data-user-id=\"7\">@ada</span> see <a class=\"l\" data-kind=\"link\" data-link-kind=\"web\" href=\"https://example.com/\" rel=\"noopener noreferrer\" target=\"_blank\">https://example.com</a> and <span data-kind=\"botCommand\" data-command=\"/help\">/help</span>\n<em data-mark=\"italic\">second</em> line <strong class=\"b\" data-mark=\"bold\">**b**</strong></p><pre data-blank-lines=\"1\" data-kind=\"codeBlock\" data-language=\"ts\" dir=\"ltr\"><code>const x = 1</code></pre><blockquote data-blank-lines=\"1\" data-kind=\"quote\" dir=\"ltr\"><p class=\"p\" data-kind=\"paragraph\" dir=\"ltr\">&gt; quoted line</p></blockquote><code data-blank-lines=\"1\" data-kind=\"mathBlock\" dir=\"ltr\">$$E=mc^2$$</code><p class=\"p\" data-blank-lines=\"1\" data-kind=\"paragraph\" dir=\"ltr\">end <span data-kind=\"threadRef\" data-chat-id=\"9\">#t</span> math <code data-kind=\"math\">x^2</code> <u data-mark=\"underline\">z</u></p></div>"

describe("MessageText default variant", () => {
  it("renders the same tree as before the inline variant", () => {
    const expected = canonical(parse(baseline))
    expect(canonical(rendered())).toBe(expected)
    expect(canonical(rendered({ inline: false }))).toBe(expected)
  })
})

describe("MessageText inline variant", () => {
  const host = rendered({ inline: true })

  it("renders phrasing content only", () => {
    expect(host.querySelector("div, p, pre, blockquote, ul, ol, table, section")).toBeNull()
    const root = host.firstElementChild
    expect(root?.tagName).toBe("SPAN")
    expect(root?.getAttribute("data-kind")).toBe("messageText")
    expect(root?.getAttribute("class")).toBe("r")
  })

  it("renders paragraphs as spans with line breaks as br", () => {
    const paragraphs = host.querySelectorAll('[data-kind="paragraph"]')
    expect(Array.from(paragraphs, (node) => node.tagName)).toEqual(["SPAN", "SPAN", "SPAN"])
    const first = paragraphs[0]
    expect(first?.getAttribute("class")).toBe("p")
    expect(first?.querySelectorAll("br")).toHaveLength(1)
    expect(first?.textContent).toBe("Hi @ada see https://example.com and /helpsecond line **b**")
  })

  it("keeps inline nodes as in the default variant", () => {
    expect(host.querySelector('[data-kind="mention"]')?.textContent).toBe("@ada")
    const link = host.querySelector('a[data-kind="link"]')
    expect(link?.getAttribute("href")).toBe("https://example.com/")
    expect(link?.getAttribute("rel")).toBe("noopener noreferrer")
    expect(host.querySelector('[data-kind="botCommand"]')?.getAttribute("data-command")).toBe("/help")
    expect(host.querySelector('[data-kind="threadRef"]')?.getAttribute("data-chat-id")).toBe("9")
    expect(host.querySelector('code[data-kind="math"]')?.textContent).toBe("x^2")
    expect(host.querySelector("strong")?.textContent).toBe("**b**")
    expect(host.querySelector("em")?.textContent).toBe("second")
    expect(host.querySelector("u")?.textContent).toBe("z")
  })

  it("degrades code blocks, quotes and display math to inline forms", () => {
    const code = host.querySelector('[data-kind="codeBlock"]')
    expect(code?.tagName).toBe("CODE")
    expect(code?.getAttribute("data-language")).toBe("ts")
    expect(code?.getAttribute("dir")).toBe("ltr")
    expect(code?.textContent).toBe("const x = 1")
    const quote = host.querySelector('[data-kind="quote"]')
    expect(quote?.tagName).toBe("SPAN")
    expect(quote?.textContent).toBe("> quoted line")
    const math = host.querySelector('[data-kind="mathBlock"]')
    expect(math?.tagName).toBe("CODE")
    expect(math?.textContent).toBe("$$E=mc^2$$")
  })

  it("separates blocks with one br each", () => {
    expect(host.querySelectorAll('br[data-kind="blockBreak"]')).toHaveLength(4)
  })

  it("breaks multi-line code and multi-paragraph quotes with br", () => {
    const source = "a\nb\n\n> one\n>\n> two"
    const multi = buildTextDocument(source, [
      { type: "pre", offset: 0, length: 3 },
      { type: "blockquote", offset: 5, length: 13 },
    ] as unknown as EntityInput[])
    const out = rendered({ document: multi, inline: true, classNames: {} })
    const code = out.querySelector('[data-kind="codeBlock"]')
    expect(code && canonical(parse(code.outerHTML))).toBe(canonical(parse('<code data-kind="codeBlock" dir="ltr">a<br>b</code>')))
    expect(out.querySelector("div, p, pre, blockquote")).toBeNull()
  })

  it("makes interactive nodes keyboard-reachable when handlers are given", () => {
    const mention = rendered({ inline: true, onMention: () => {} }).querySelector('[data-kind="mention"]')
    expect(mention && canonical(parse(mention.outerHTML))).toBe(
      canonical(parse('<span data-kind="mention" data-mention="user" data-user-id="7" role="link" tabindex="0">@ada</span>')),
    )
  })
})
