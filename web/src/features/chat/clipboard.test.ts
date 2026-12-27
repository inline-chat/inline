// @vitest-environment happy-dom
/** What a copy writes, from rows and from a selection on the page. */
import type { ContentBlock, MessageRow, TextRange } from "@inline/core-protocol"
import type { UserID } from "@inline/ids"
import { message } from "@inline/reactive/testing"
import { afterEach, describe, expect, it } from "vitest"
import { rowContent, rowsContent, selectedContent, toClip } from "./clipboard"

const ada = "7" as UserID
const alan = "8" as UserID
const row = (text: string, more: Partial<MessageRow> = {}): MessageRow => message(5, 1, text, { fromId: ada, ...more })
const rich = (text: string, blocks: (at: (words: string) => TextRange) => ContentBlock[], entities?: MessageRow["entities"]) =>
  row(text, { blocks: blocks((words) => ({ offset: text.indexOf(words), length: words.length })), ...(entities ? { entities } : {}) })
const textOf = (value: MessageRow) => rowContent(value).text

describe("a whole message", () => {
  it("keeps its formatting, and a link only where it may lead", () => {
    const value = row("bold and link and bad", {
      entities: [
        { type: "bold", offset: 0, length: 4 },
        { type: "textUrl", offset: 9, length: 4, url: "https://inline.chat/docs" },
        { type: "textUrl", offset: 18, length: 3, url: "javascript:alert(1)" },
      ],
    })
    expect(toClip(rowContent(value))).toEqual({
      text: "bold and link and bad",
      html: '<b>bold</b> and <a href="https://inline.chat/docs">link</a> and bad',
    })
  })

  it("writes an agent's blocks as they read: markers, cells, code and a bold heading", () => {
    const value = rich("Plan one two deep a b c d code run() after", (at) => [
      { kind: "heading", level: 2, text: at("Plan") },
      {
        kind: "list",
        style: "ordered",
        start: 3,
        items: [
          { children: [{ kind: "paragraph", text: at("one") }] },
          { children: [{ kind: "paragraph", text: at("two") }, { kind: "list", items: [{ checked: true, children: [{ kind: "paragraph", text: at("deep") }] }] }] },
        ],
      },
      { kind: "table", rows: [[at("a "), at("b")], [at("c "), at("d")]], alignments: [] },
      { kind: "code", language: "ts", text: at("run()") },
      { kind: "quote", children: [{ kind: "paragraph", text: at("after") }] },
    ], [{ type: "italic", offset: 9, length: 3 }])
    expect(textOf(value)).toBe("Plan\n\n3. one\n4. two\n  ☑ deep\n\na \tb\nc \td\n\nrun()\n\nafter")
    expect(toClip(rowContent(value)).html).toContain("<b>Plan</b><br><br>3. one<br>4. <i>two</i><br>")
    expect(toClip(rowContent(value)).html).toContain("<pre>run()</pre>")
  })

  it("has every text of a card, and the message's own text when its blocks cannot be drawn", () => {
    const card = rich("Deploy? rm -rf dist Cleans up", (at) => [
      { kind: "approval", title: at("Deploy?"), command: at("rm -rf dist"), children: [{ kind: "paragraph", text: at("Cleans up") }], actionIds: [] },
    ])
    expect(textOf(card)).toBe("Deploy?\nrm -rf dist\nCleans up")
    expect(textOf(row("all of it", { blocks: [{ kind: "paragraph", text: { offset: 4, length: 99 } }] }))).toBe("all of it")
  })

  it("names the senders of several only when they differ, and leaves out what has no words", () => {
    const name = ({ fromId }: MessageRow) => (fromId === ada ? "Ada" : "Alan")
    const by = (fromId: UserID, text: string) => row(text, { fromId })
    expect(rowsContent([by(ada, "one"), by(ada, "two")], name).text).toBe("one\n\ntwo")
    expect(rowsContent([by(ada, "one"), by(alan, "")], name).text).toBe("one")
    expect(rowsContent([by(ada, "one"), by(ada, "two"), by(alan, "three"), by(ada, "four")], name).text).toBe("Ada:\none\n\ntwo\n\nAlan:\nthree\n\nAda:\nfour")
  })
})

describe("a selection on the page", () => {
  afterEach(() => {
    getSelection()?.removeAllRanges()
    document.body.replaceChildren()
  })

  const page = () => {
    document.body.innerHTML = `
      <div id="area"><div data-message-bubble><button>Ada</button><div data-kind="messageText"><p>first <strong>bold words</strong> line\nsecond</p></div><span>10:45</span></div>
      <div data-message-bubble><div data-block="list"><ol><li data-marker="1."><span data-list-mark>1.</span><div data-block="paragraph"><div data-kind="messageText"><p>one</p></div></div></li><li data-marker="2."><span data-list-mark>2.</span><div data-block="paragraph"><div data-kind="messageText"><p>two</p></div></div></li></ol></div>
      <div data-block="code"><figcaption>TypeScript</figcaption><pre><code>run()</code></pre></div>
      <div data-block="diff"><pre><span>-old</span><span>+new</span></pre></div><div data-block="steps"><ul><li>Build</li></ul></div></div><textarea></textarea></div>`
    return document.getElementById("area")!
  }
  const select = (from: Node, at: number, to: Node, end: number) => getSelection()!.setBaseAndExtent(from, at, to, end)
  const words = (area: HTMLElement, selector: string, index = 0) => area.querySelectorAll(selector)[index]!.firstChild!

  it("is only the messages' words, whatever else it touches", () => {
    const area = page()
    select(area, 0, area, area.childNodes.length)
    expect(selectedContent(area)).toMatchObject({ text: "first bold words line\nsecond\n\n1. one\n2. two\n\nrun()\n\n-old\n+new\n\nBuild", entities: [{ type: "bold", offset: 6, length: 10 }, { type: "pre" }, { type: "pre" }] })
  })

  it("keeps the formatting around a part, and starts a list inside an item without its marker", () => {
    const area = page()
    select(words(area, "strong"), 5, words(area, "strong"), 10)
    expect(selectedContent(area)).toMatchObject({ text: "words", entities: [{ type: "bold", offset: 0, length: 5 }] })
    select(words(area, "li p"), 1, words(area, "li p", 1), 3)
    expect(selectedContent(area)?.text).toBe("ne\n2. two")
  })

  it("keeps the markers of items that are selected whole, and nothing of one that is only touched", () => {
    const area = page()
    select(words(area, "li p"), 0, words(area, "li p", 1), 3)
    expect(selectedContent(area)?.text).toBe("1. one\n2. two")
    // A triple click selects up to the start of the next item.
    select(words(area, "li p"), 0, area.querySelectorAll("li")[1]!, 0)
    expect(selectedContent(area)?.text).toBe("one")
    select(words(area, "li p"), 3, words(area, "li p", 1), 3)
    expect(selectedContent(area)?.text).toBe("2. two")
  })

  it("keeps the empty lines between paragraphs, but not above the first one", () => {
    const area = page()
    area.querySelector("[data-kind=messageText]")!.innerHTML = '<p data-blank-lines="1">one</p><p data-blank-lines="2">two</p><p>three</p><blockquote data-blank-lines="1"><p>four</p></blockquote><code data-kind="mathBlock" data-blank-lines="1">x</code><p data-blank-lines="1">five</p>'
    const text = area.querySelector("[data-kind=messageText]")!
    select(text, 0, text, 6)
    expect(selectedContent(area)?.text).toBe("one\n\n\ntwo\nthree\n\nfour\n\nx\n\nfive")
  })

  it("leaves a part of one code block, and no selection, to the browser", () => {
    const area = page()
    expect(selectedContent(area)).toBeUndefined()
    select(words(area, "code"), 0, words(area, "code"), 3)
    expect(selectedContent(area)).toBeUndefined()
  })
})
