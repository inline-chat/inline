// @vitest-environment happy-dom
/** What the block views put on the page: what is said and to whom, what can be opened, and what a form sends. */
import type { ContentBlock, MessageRow, TextRange } from "@inline/core-protocol"
import type { ChatID, UserID } from "@inline/ids"
import { mount, type Mounted, update } from "@inline/reactive/solid/testing"
import { afterEach, describe, expect, it, vi } from "vitest"
import { type ContentEnv, createContentEnv } from "./env"
import { MessageContent } from "./MessageContent"

// StyleX is compiled by the app's build, not by Vitest: a stand-in whose classes name the styles applied.

let mounted: Mounted | undefined
afterEach(() => {
  mounted?.unmount()
  mounted = undefined
})

type Build = (text: (value: string) => TextRange) => ContentBlock[]

const show = (build: Build, options: { out?: boolean; env?: ContentEnv; actions?: MessageRow["actions"]; format?: (text: string) => MessageRow["entities"] } = {}): HTMLElement => {
  let text = ""
  const blocks = build((value) => {
    const range = { offset: text.length, length: value.length }
    text += `${value}\n`
    return range
  })
  const message: MessageRow = {
    kind: "message",
    id: "7:m1",
    chatId: "7" as ChatID,
    messageId: "1" as never,
    fromId: "9" as UserID,
    out: options.out ?? false,
    date: 1,
    text,
    ...(options.format ? { entities: options.format(text) } : {}),
    blocks,
    state: "sent",
    ...(options.actions ? { actions: options.actions } : {}),
  }
  const env = options.env ?? createContentEnv({})
  mounted = mount(() => <MessageContent message={message} env={env} />)
  return mounted.container
}

const all = (root: ParentNode, selector: string) => [...root.querySelectorAll<HTMLElement>(selector)]
const one = (root: ParentNode, selector: string) => {
  const found = root.querySelector<HTMLElement>(selector)
  if (!found) throw new Error(`no ${selector}`)
  return found
}

describe("buttons", () => {
  it("draw a second line under the label", () => {
    const button = (actionId: string, subtitle?: string) => ({
      actionId,
      text: actionId,
      style: "default" as const,
      action: { kind: "callback" as const },
      ...(subtitle ? { subtitle } : {}),
    })
    const root = show((text) => [{ kind: "paragraph", text: text("Ready") }], { actions: [[button("Run", "on main"), button("Stop")]] })
    const [run, stop] = all(root, "button")
    expect(run!.textContent).toBe("Runon main")
    expect(one(run!, "[title]").title).toBe("Run\non main")
    expect(stop!.textContent).toBe("Stop")
  })

  it("say once, under all of them, why somebody cannot use them", () => {
    const button = (actionId: string, text: string, requiredGrant?: "approve") => ({
      actionId,
      text,
      style: "default" as const,
      action: { kind: "callback" as const },
      ...(requiredGrant ? { requiredGrant } : {}),
    })
    const reasons = (root: ParentNode) =>
      all(root, "button").map((found) => {
        const described = found.getAttribute("aria-describedby")
        return [found.textContent, described ? document.getElementById(described)?.textContent : undefined]
      })
    const env = createContentEnv({ handlers: { onAction: vi.fn() }, canUse: () => false })
    const only = "Only the agent’s owner can approve"
    const said = (root: ParentNode) => (root.textContent ?? "").split(only).length - 1

    const card = show(
      (t) => [{ kind: "approval", subject: "command", title: t("Run the tests"), command: t("bun test"), state: "pending", actionIds: ["yes", "always", "no"], children: [] }],
      { env, actions: [[button("yes", "Run", "approve"), button("always", "Always run", "approve"), button("no", "Decline")]] },
    )
    document.body.append(card)
    expect(reasons(card)).toEqual([
      ["Run", only],
      ["Always run", only],
      ["Decline", undefined],
    ])
    expect(said(card)).toBe(1)
    mounted!.unmount()

    const under = show((t) => [{ kind: "paragraph", text: t("Deploy?") }], {
      env,
      actions: [[button("a", "Deploy", "approve")], [button("b", "Deploy later", "approve")]],
    })
    document.body.append(under)
    expect(reasons(under)).toEqual([
      ["Deploy", only],
      ["Deploy later", only],
    ])
    expect(said(under)).toBe(1)
  })
})

describe("a long diff", () => {
  it("starts with its first 400 lines, and its footer shows the rest", () => {
    const diff = Array.from({ length: 1000 }, (_, index) => `+line ${index}`).join("\n")
    const root = show((t) => [{ kind: "diff", path: t("a.txt"), text: t(diff), change: "added", additions: 1000, deletions: 0 }])
    document.body.append(root)
    const lines = () => all(one(root, "pre"), "span").map((line) => line.textContent)
    expect(lines()).toHaveLength(400)
    const first = one(root, "pre span")
    const more = one(root, "button")
    expect(more.textContent).toBe("600 more lines")
    more.focus()
    update(() => more.click())
    expect(lines()).toHaveLength(1000)
    expect(lines().at(-1)).toBe("+line 999")
    expect(one(root, "pre span")).toBe(first)
    expect(root.querySelector("button")).toBeNull()
    expect(document.activeElement).toBe(one(root, "pre"))
  })
})

describe("lists", () => {
  it("are lists to a screen reader, with their numbers and whether a task is done", () => {
    const root = show((t) => [
      { kind: "list", style: "unordered", items: [{ children: [{ kind: "paragraph", text: t("Bullet") }] }] },
      { kind: "list", style: "ordered", start: 9, items: ["Nine", "Ten"].map((text) => ({ children: [{ kind: "paragraph", text: t(text) }] })) },
      {
        kind: "list",
        style: "unordered",
        items: [
          { checked: true, children: [{ kind: "paragraph", text: t("Shipped") }] },
          { checked: false, children: [{ kind: "paragraph", text: t("Written") }] },
        ],
      },
    ])
    expect(all(root, "[role='list']").map((list) => list.localName)).toEqual(["ul", "ol", "ul"])
    const items = all(root, "li")
    expect(items.map((item) => item.textContent)).toEqual(["Bullet", "9.Nine", "10.Ten", "Shipped", "Written"])
    expect(items.map((item) => item.querySelector("[role='img']")?.getAttribute("aria-label"))).toEqual([
      undefined,
      undefined,
      undefined,
      "Done",
      "Not done",
    ])
  })

  it("keep each item's marker on the side its text starts from", () => {
    const root = show((t) => [
      {
        kind: "list",
        style: "unordered",
        items: ["English", "این فارسی است"].map((text) => ({ children: [{ kind: "paragraph" as const, text: t(text) }] })),
      },
    ])
    expect(all(root, "li").map((item) => item.getAttribute("dir"))).toEqual(["ltr", "rtl"])
  })
})

describe("the direction of a block", () => {
  it("is its own text's, whatever the page's is", () => {
    const root = show((t) => [
      { kind: "quote", children: [{ kind: "paragraph", text: t("یک نقل قول") }] },
      { kind: "table", rows: [[t("نام"), t("مقدار")]], alignments: [] },
      { kind: "fields", fields: [{ label: t("Command"), value: t("bun test"), monospace: true }] },
      { kind: "code", text: t("let x = 1") },
    ])
    expect(one(root, "blockquote").getAttribute("dir")).toBe("rtl")
    expect(one(root, "[role='region']").getAttribute("dir")).toBe("rtl")
    expect(one(root, "dl").getAttribute("dir")).toBe("ltr")
    expect(one(root, "figure").getAttribute("dir")).toBe("ltr")
  })
})

describe("code", () => {
  it("names its language, and keeps line numbers out of what is read, selected and copied", () => {
    const onCopyText = vi.fn()
    const root = show((t) => [{ kind: "code", language: "ts", text: t("const a = 1\nconst b = 2") }], {
      env: createContentEnv({ handlers: { onCopyText } }),
    })
    expect(one(root, "figcaption").textContent).toContain("TypeScript")
    expect(one(root, "pre").textContent).toBe("const a = 1\nconst b = 2")
    const numbers = one(root, "figure [aria-hidden='true'].lineNumbers")
    expect(numbers.textContent).toBe("1\n2")
    one(root, "button[aria-label='Copy code']").click()
    expect(onCopyText).toHaveBeenCalledWith("const a = 1\nconst b = 2")
  })

  it("holds its header in sight, in a figure that clips and so does not hold it itself", () => {
    const root = show((t) => [{ kind: "code", language: "ts", text: t("a") }])
    const header = one(root, "figcaption")
    expect(header.classList.contains("codeHeaderInSight")).toBe(true)
    expect(header.parentElement!.classList.contains("codeFigure")).toBe(true)
  })

  it("in a quote has a header of the quote's ground that stays in sight too", () => {
    const build: Build = (t) => [{ kind: "quote", children: [{ kind: "code", language: "ts", text: t("a") }] }]
    expect(one(show(build), "blockquote").classList.contains("quoteOfBlocks")).toBe(true)
    mounted!.unmount()
    expect(one(show(build, { out: true }), "blockquote").classList.contains("quoteOfBlocksOutgoing")).toBe(true)
  })

  it("has no header without a language, and still copies", () => {
    const onCopyText = vi.fn()
    const root = show((t) => [{ kind: "code", text: t("make") }], { env: createContentEnv({ handlers: { onCopyText } }) })
    expect(root.querySelector("figcaption")).toBeNull()
    expect(root.querySelector(".lineNumbers")).toBeNull()
    one(root, "button[aria-label='Copy code']").click()
    expect(onCopyText).toHaveBeenCalledWith("make")
  })
})

describe("a table", () => {
  it("is copied as Markdown, and as a real table with its links and bold and no markup of its own", () => {
    const onCopyText = vi.fn()
    const root = show(
      (t) => [
        {
          kind: "table",
          rows: [
            [t("Route"), t("p95")],
            [t("GET /a | b"), t("12 ms")],
            [t('<img src=x onerror="a()">'), t("two\nlines")],
          ],
          alignments: [undefined, "right"],
        },
      ],
      {
        env: createContentEnv({ handlers: { onCopyText } }),
        format: (text) => [
          { type: "textUrl", offset: text.indexOf("GET"), length: 3, url: "https://example.com/get" },
          { type: "bold", offset: text.indexOf("12"), length: 2 },
        ],
      },
    )
    update(() => one(root, "button[aria-label='Copy table']").click())
    expect(onCopyText).toHaveBeenCalledTimes(1)
    const [text, html] = onCopyText.mock.calls[0] as [string, string]
    expect(text).toBe('| Route | p95 |\n| --- | ---: |\n| GET /a \\| b | 12 ms |\n| <img src=x onerror="a()"> | two lines |')
    const pasted = new DOMParser().parseFromString(html, "text/html")
    expect([...pasted.querySelectorAll("tr")].map((row) => [...row.children].map((cell) => cell.textContent))).toEqual([
      ["Route", "p95"],
      ["GET /a | b", "12 ms"],
      ['<img src=x onerror="a()">', "twolines"],
    ])
    expect(pasted.querySelector("img")).toBeNull()
    expect(pasted.querySelectorAll("th")).toHaveLength(2)
    expect(html).toContain('<td><a href="https://example.com/get">GET</a> /a | b</td><td style="text-align: right"><b>12</b> ms</td>')
    expect(html).toContain("two<br>lines")
    expect(one(root, "button").getAttribute("aria-label")).toBe("Copied")
  })

  it("is copied in the direction it is shown in", () => {
    const onCopyText = vi.fn()
    const root = show((t) => [{ kind: "table", rows: [[t("مسیر"), t("زمان")], [t("/a"), t("12")]], alignments: [] }], {
      env: createContentEnv({ handlers: { onCopyText } }),
    })
    expect(one(root, "[role=region]").getAttribute("dir")).toBe("rtl")
    update(() => one(root, "button").click())
    expect(onCopyText.mock.calls[0]![1]).toContain('<table dir="rtl">')
  })
})

describe("a line of an agent's work", () => {
  it("opens when there is something in it, and is only a line when there is not", () => {
    const root = show((t) => [
      { kind: "disclosure", style: "progress", activity: "read", summary: t("Read 3 files"), children: [{ kind: "paragraph", text: t("a.ts") }] },
      { kind: "disclosure", style: "progress", activity: "command", status: "failed", summary: t("bun test"), children: [] },
    ])
    const [read, command] = all(root, "[data-block='disclosure']")
    expect(read?.querySelector("details")).not.toBeNull()
    expect(read?.textContent).toBe("Read 3 files")
    expect(command?.querySelector("details, summary, button")).toBeNull()
    // A failed command is the agent's working detail: no sign of it.
    expect(command?.querySelector("[role='img']")).toBeNull()
    expect(command?.textContent).toBe("bun test")

    update(() => {
      one(root, "details").setAttribute("open", "")
      one(root, "details").dispatchEvent(new Event("toggle"))
    })
    expect(read?.textContent).toBe("Read 3 filesa.ts")
  })
})

describe("cards in an own bubble", () => {
  it("have the gray of others' bubbles, as the accent color would swallow their buttons", () => {
    const build: Build = (t) => [
      { kind: "approval", title: t("Run it"), command: t("make"), children: [], state: "pending", actionIds: [] },
      { kind: "callout", tone: "info", title: t("Note"), children: [] },
      { kind: "paragraph", text: t("Words") },
    ]
    const grounds = (root: HTMLElement) =>
      all(root, "[data-block]").map((block) => block.querySelector(":scope > .cardOnAccent") !== null)
    expect(grounds(show(build, { out: true }))).toEqual([true, true, false])
    mounted?.unmount()
    expect(grounds(show(build))).toEqual([false, false, false])
  })
})

describe("an approval", () => {
  it("shows all of the command that is being approved", () => {
    const command = `rm -rf ${"a-long-folder-name/".repeat(20)}`
    const root = show((t) => [{ kind: "approval", title: t("Clean up"), command: t(command), children: [], state: "pending", actionIds: [] }])
    expect(one(root, "pre").textContent).toBe(command)
  })
})

describe("a form", () => {
  type Submit = NonNullable<ContentEnv["handlers"]["onSubmitForm"]>
  const option = (t: (value: string) => TextRange, optionId: string, extra: { preview?: string; recommended?: boolean } = {}) => ({
    optionId,
    label: t(optionId),
    recommended: extra.recommended ?? false,
    ...(extra.preview ? { preview: t(extra.preview) } : {}),
  })
  const open = (fields: (t: (value: string) => TextRange) => Extract<ContentBlock, { kind: "form" }>["fields"]) => {
    const onSubmitForm = vi.fn<Submit>(() => Promise.resolve())
    const root = show((t) => [{ kind: "form", formId: "f", fields: fields(t), closed: false }], {
      env: createContentEnv({ handlers: { onSubmitForm } }),
    })
    const type = (value: string) => {
      const field = one(root, "input[aria-label='Your answer']") as HTMLInputElement
      update(() => {
        field.value = value
        field.dispatchEvent(new Event("input", { bubbles: true }))
      })
    }
    const pick = (index: number) => update(() => all(root, "input[type='radio'], input[type='checkbox']")[index]?.click())
    const submit = () => {
      update(() => one(root, "form").dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })))
      return onSubmitForm.mock.lastCall?.[0].values
    }
    return { root, type, pick, submit }
  }

  it("takes an answer of one's own as the choice it is, and keeps it when another is picked meanwhile", () => {
    const { root, type, pick, submit } = open((t) => [
      {
        fieldId: "color",
        label: t("Color"),
        required: true,
        input: { kind: "select", multiple: false, allowOther: true, defaultOptionIds: ["red"], options: [option(t, "red"), option(t, "blue")] },
      },
    ])
    const checked = () => all(root, "input[type='radio']").map((input) => (input as HTMLInputElement).checked)
    expect(checked()).toEqual([true, false, false])
    type("teal")
    expect(checked()).toEqual([false, false, true])
    pick(1)
    expect(checked()).toEqual([false, true, false])
    expect((one(root, "input[aria-label='Your answer']") as HTMLInputElement).value).toBe("teal")
    pick(2)
    expect(submit()).toEqual([{ fieldId: "color", value: { kind: "selection", optionIds: [], otherText: "teal" } }])
  })

  it("adds an own answer to the picked options when several may be chosen", () => {
    const { type, pick, submit } = open((t) => [
      {
        fieldId: "tags",
        label: t("Tags"),
        required: false,
        input: { kind: "select", multiple: true, allowOther: true, defaultOptionIds: [], options: [option(t, "a"), option(t, "b")] },
      },
    ])
    pick(1)
    type("c")
    pick(0)
    expect(submit()).toEqual([{ fieldId: "tags", value: { kind: "selection", optionIds: ["b", "a"], otherText: "c" } }])
  })

  it("offers the own answer in a menu too", () => {
    const { root, type, submit } = open((t) => [
      {
        fieldId: "size",
        label: t("Size"),
        required: true,
        input: {
          kind: "select",
          multiple: false,
          allowOther: true,
          defaultOptionIds: [],
          options: ["1", "2", "3", "4", "5", "6", "7"].map((id) => option(t, id)),
        },
      },
    ])
    const menu = one(root, "select") as HTMLSelectElement
    expect([...menu.options].at(-1)?.textContent).toBe("Other")
    type("8")
    expect(menu.selectedOptions[0]?.textContent).toBe("Other")
    expect(submit()).toEqual([{ fieldId: "size", value: { kind: "selection", optionIds: [], otherText: "8" } }])
  })

  it("shows one preview: the chosen option's, or before a choice the recommended one's, dimmed", () => {
    const { root, pick } = open((t) => [
      {
        fieldId: "plan",
        label: t("Plan"),
        required: true,
        input: {
          kind: "select",
          multiple: false,
          allowOther: false,
          defaultOptionIds: [],
          options: [option(t, "plain"), option(t, "small", { preview: "one file" }), option(t, "large", { preview: "ten files", recommended: true })],
        },
      },
    ])
    const shown = () =>
      all(root, "[aria-label='Preview'] code")
        .filter((code) => !code.classList.contains("previewHidden"))
        .map((code) => [code.textContent, code.classList.contains("previewDimmed")])
    expect(shown()).toEqual([["ten files", true]])
    pick(1)
    expect(shown()).toEqual([["one file", false]])
  })
})
