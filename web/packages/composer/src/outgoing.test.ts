import { describe, expect, it } from "vitest"
import { prepareOutgoingText } from "./outgoing"

const pick = (text: string) => {
  const out = prepareOutgoingText(text)
  return {
    text: out.text,
    entities: out.entities.map((e) => ({ type: e.type, text: out.text.slice(e.offset, e.offset + e.length), ...(e.url ? { url: e.url } : {}), ...(e.language ? { language: e.language } : {}) })),
  }
}

describe("prepareOutgoingText", () => {
  it("turns typed markdown into entities and removes the markers", () => {
    expect(pick("**Bold** and _italic_ and ~~gone~~ and `code`")).toEqual({
      text: "Bold and italic and gone and code",
      entities: [
        { type: "bold", text: "Bold" },
        { type: "italic", text: "italic" },
        { type: "strikethrough", text: "gone" },
        { type: "code", text: "code" },
      ],
    })
  })

  it("makes a fenced block with its language, and shields code from other markers", () => {
    expect(pick("see:\n```ts\nconst a = **b** // x_y_z\n```")).toEqual({
      text: "see:\nconst a = **b** // x_y_z\n",
      entities: [{ type: "pre", text: "const a = **b** // x_y_z\n", language: "ts" }],
    })
    expect(pick("`**not bold**` **bold**").entities).toEqual([
      { type: "code", text: "**not bold**" },
      { type: "bold", text: "bold" },
    ])
  })

  it("keeps the brackets an address opened itself, typed plainly or in Markdown", () => {
    const wiki = "https://en.wikipedia.org/wiki/Swift_(programming_language)"
    expect(pick(wiki).entities).toEqual([{ type: "url", text: wiki }])
    expect(pick(`(see ${wiki}).`).entities).toEqual([{ type: "url", text: wiki }])
    expect(pick("(https://inline.chat/docs)").entities).toEqual([{ type: "url", text: "https://inline.chat/docs" }])
    expect(pick("inline.chat/a_(b)!").entities).toEqual([{ type: "url", text: "inline.chat/a_(b)" }])
    expect(pick(`a [language](${wiki}) b`)).toEqual({ text: "a language b", entities: [{ type: "textUrl", text: "language", url: wiki }] })
    expect(pick("([docs](https://inline.chat/docs))")).toEqual({
      text: "(docs)",
      entities: [{ type: "textUrl", text: "docs", url: "https://inline.chat/docs" }],
    })
  })

  it("links markdown links, URLs and emails, without eating sentence punctuation", () => {
    expect(pick("Read [the docs](https://inline.chat/docs). Also https://github.com/inline, inline.chat or mo@inline.chat.")).toEqual({
      text: "Read the docs. Also https://github.com/inline, inline.chat or mo@inline.chat.",
      entities: [
        { type: "textUrl", text: "the docs", url: "https://inline.chat/docs" },
        { type: "url", text: "https://github.com/inline" },
        { type: "url", text: "inline.chat" },
        { type: "email", text: "mo@inline.chat" },
      ],
    })
  })

  it("leaves snake_case, lone markers and file names alone", () => {
    expect(pick("use some_var_name and 2 * 3 * 4 in notes.txt")).toEqual({ text: "use some_var_name and 2 * 3 * 4 in notes.txt", entities: [] })
  })

  it("keeps entities the composer made, moved with the text, and never formats inside a mention", () => {
    const text = "**hi** @Pat_x_y"
    const out = prepareOutgoingText(text, [{ type: "mention", offset: 7, length: 8, userId: "7" as never }])
    expect(out.text).toBe("hi @Pat_x_y")
    expect(out.entities).toEqual([
      { type: "bold", offset: 0, length: 2 },
      { type: "mention", offset: 3, length: 8, userId: "7" },
    ])
  })

  it("counts in UTF-16 code units around emoji", () => {
    const out = prepareOutgoingText("👋 **hey** 👋")
    expect(out.text).toBe("👋 hey 👋")
    expect(out.entities).toEqual([{ type: "bold", offset: 3, length: 3 }])
  })

  it("never strips markers inside a URL", () => {
    expect(pick("doc https://docs.google.com/d/1-_aBcD_-xyz/edit and ?v=_abc_")).toEqual({
      text: "doc https://docs.google.com/d/1-_aBcD_-xyz/edit and ?v=_abc_",
      entities: [{ type: "url", text: "https://docs.google.com/d/1-_aBcD_-xyz/edit" }],
    })
    expect(pick("**https://inline.chat**")).toEqual({
      text: "https://inline.chat",
      entities: [
        { type: "url", text: "https://inline.chat" },
        { type: "bold", text: "https://inline.chat" },
      ],
    })
  })

  it("keeps a one-line fence whole: the first word is not a language", () => {
    expect(pick("run ```npm install``` now")).toEqual({
      text: "run npm install now",
      entities: [{ type: "pre", text: "npm install" }],
    })
  })

  it("formats around a mention the composer made", () => {
    const out = prepareOutgoingText("**@mo** please look", [{ type: "mention", offset: 2, length: 3, userId: "1" as never }])
    expect(out.text).toBe("@mo please look")
    expect(out.entities).toEqual([
      { type: "mention", offset: 0, length: 3, userId: "1" },
      { type: "bold", offset: 0, length: 3 },
    ])
  })

  it("does not link script names like deploy.sh, but links notion.so and inline.chat", () => {
    expect(pick("run deploy.sh then see notion.so").entities).toEqual([{ type: "url", text: "notion.so" }])
  })

  it("stays fast on a long line of unclosed markers", () => {
    const started = performance.now()
    // Reading each marker's line to its end takes many times the limit.
    prepareOutgoingText("** ".repeat(100_000))
    prepareOutgoingText("**a ".repeat(100_000))
    expect(performance.now() - started).toBeLessThan(4_000)
  })

  it("marks bot commands as the mac does, not paths", () => {
    expect(pick("/summarize now, then /plan@claude_bot and ls /usr/bin or a/b").entities).toEqual([
      { type: "botCommand", text: "/summarize" },
      { type: "botCommand", text: "/plan@claude_bot" },
    ])
  })

  it("does not empty a message made only of markers", () => {
    expect(prepareOutgoingText("****").text).toBe("****")
  })

  it("turns runs of > lines into one blockquote each, without their prefixes (Mac quote lines)", () => {
    expect(pick("> first\n> **second**\n>\n> third\n\nmy reply\n> again")).toEqual({
      text: "first\nsecond\n\nthird\n\nmy reply\nagain",
      entities: [
        { type: "blockquote", text: "first\nsecond\n\nthird" },
        { type: "bold", text: "second" },
        { type: "blockquote", text: "again" },
      ],
    })
  })

  it("leaves > inside code, mid-line, without a space, or alone as text", () => {
    expect(pick("```\n> not a quote\n```").entities).toEqual([{ type: "pre", text: "> not a quote\n" }])
    expect(pick("a > b").entities).toEqual([])
    expect(pick(">no space").text).toBe(">no space")
    expect(pick(">\n>").text).toBe(">\n>")
  })

  it("finds links, addresses and commands inside a quote", () => {
    expect(pick("> see https://inline.chat and mo@inline.chat\n> /start").entities).toEqual([
      { type: "blockquote", text: "see https://inline.chat and mo@inline.chat\n/start" },
      { type: "url", text: "https://inline.chat" },
      { type: "email", text: "mo@inline.chat" },
      { type: "botCommand", text: "/start" },
    ])
  })
})
