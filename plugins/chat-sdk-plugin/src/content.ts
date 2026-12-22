import {
  cardChildToFallbackText,
  stringifyMarkdown,
  type AdapterPostableMessage,
  type CardChild,
  type ButtonElement,
  type CardElement,
} from "chat"
import { escapeMarkdown } from "./markdown.js"
import type { BotMessageAction } from "@inline-chat/bot-api-types"

export function renderContent(message: AdapterPostableMessage) {
  if (typeof message === "string") return { text: message, parse_markdown: true }
  if ("raw" in message) return { text: message.raw, parse_markdown: false }
  if ("markdown" in message) return { text: message.markdown, parse_markdown: true }
  if ("ast" in message) return { text: stringifyMarkdown(message.ast), parse_markdown: true }
  const card: CardElement = "card" in message ? message.card : message
  const rendered = renderCard(card, true)
  // Links are also readable as text. Keep them there when the buttons would not fit, or when
  // nothing else would be left to say.
  if (rendered.text && fitsButtonLimits(rendered.actions)) return rendered
  const plain = renderCard(card, false)
  if (!fitsButtonLimits(plain.actions)) throw new Error("Inline supports at most 8 rows of 8 buttons")
  return plain
}

const fitsButtonLimits = (actions: BotMessageAction[][]) =>
  actions.length <= 8 && actions.every((row) => row.length <= 8)

const buttonStyle = (style: ButtonElement["style"]) =>
  style === "primary"
    ? { style: "primary" as const }
    : style === "danger"
    ? { style: "destructive" as const }
    : {}

/** The button ID the app chose, without the prefix `renderCard` gives a repeated one. */
export const cardActionId = (actionId: string) => actionId.replace(/^inline-repeat-\d+:/, "")

function renderCard(card: CardElement, linkButtons: boolean) {
  const lines: string[] = [card.title, card.subtitle].filter((text): text is string => !!text).map(escapeMarkdown)
  const actions: BotMessageAction[][] = []
  const usedIds = new Set<string>()
  let links = 0
  let repeats = 0
  const url = (value: string) => {
    if (!/^https?:\/\//i.test(value)) throw new Error("Card image and link URLs must use HTTP(S)")
    return value
      .replace(/ /g, "%20")
      .replace(/\(/g, "%28")
      .replace(/\)/g, "%29")
      .replace(/[\r\n]/g, "")
  }
  if (card.imageUrl) lines.push(`![](${url(card.imageUrl)})`)
  function visit(child: CardChild): void {
    switch (child.type) {
      case "text":
        lines.push(child.style === "bold" ? `**${child.content}**` : child.content)
        return
      case "divider":
        lines.push("---")
        return
      case "section":
        child.children.forEach(visit)
        return
      case "fields":
        child.children.forEach((field) =>
          lines.push(`**${escapeMarkdown(field.label)}**: ${escapeMarkdown(field.value)}`),
        )
        return
      case "image":
        lines.push(`![${escapeMarkdown(child.alt ?? "")}](${url(child.url)})`)
        return
      case "link":
        lines.push(`[${escapeMarkdown(child.label)}](${url(child.url)})`)
        return
      case "table": {
        const cell = (value: string) => escapeMarkdown(value).replace(/\n/g, " ")
        lines.push(
          [
            `| ${child.headers.map(cell).join(" | ")} |`,
            `| ${child.headers
              .map((_, index) =>
                child.align?.[index] === "center" ? ":---:" : child.align?.[index] === "right" ? "---:" : "---",
              )
              .join(" | ")} |`,
            ...child.rows.map((row) => `| ${row.map(cell).join(" | ")} |`),
          ].join("\n"),
        )
        return
      }
      case "actions": {
        const row: BotMessageAction[] = []
        for (const button of child.children) {
          if (button.type === "link-button") {
            const target = url(button.url)
            // Inline refuses longer button labels and URLs.
            if (linkButtons && button.label.trim().length <= 64 && target.length <= 2048) {
              row.push({
                type: "open_url",
                action_id: `inline-link-${++links}`,
                text: button.label,
                url: target,
                ...buttonStyle(button.style),
              })
            } else lines.push(`[${escapeMarkdown(button.label)}](${target})`)
            continue
          }
          // Inline has no selects, modals or inactive buttons; their label stays readable.
          if (button.type !== "button" || button.disabled || button.callbackUrl || button.actionType === "modal") {
            lines.push(escapeMarkdown(button.label))
            continue
          }
          // Cards may give several buttons one ID and tell them apart by value; Inline needs unique IDs.
          const actionId = usedIds.has(button.id) ? `inline-repeat-${++repeats}:${button.id}` : button.id
          usedIds.add(button.id)
          const action = {
            type: "callback" as const,
            action_id: actionId,
            text: button.label,
            ...buttonStyle(button.style),
          }
          row.push(button.value !== undefined ? { ...action, callback_data: button.value } : action)
        }
        if (row.length) actions.push(row)
        return
      }
      default: {
        const fallback = cardChildToFallbackText(child)
        // Several lines mean a text table, which only lines up as code.
        if (fallback) lines.push(fallback.includes("\n") ? `\`\`\`\n${fallback}\n\`\`\`` : escapeMarkdown(fallback))
      }
    }
  }
  card.children.forEach(visit)
  // Use the same server Markdown parser as ordinary messages; preserve callback controls.
  return { text: lines.join("\n\n"), parse_markdown: true, actions }
}

export type OutboundFile = { name: string; data: Blob }

/** Files to upload with a message: `files`, then `attachments` that carry their data. */
export function outboundFiles(message: AdapterPostableMessage): OutboundFile[] {
  if (typeof message === "string") return []
  const files = "files" in message ? message.files ?? [] : []
  const attachments = "attachments" in message ? message.attachments ?? [] : []
  return [
    ...files.map((file) => outboundFile(file.data, file.filename, file.mimeType)),
    ...attachments.flatMap(({ data, name, mimeType }) =>
      data ? [outboundFile(data, name ?? `attachment.${mimeType?.split("/")[1] ?? "bin"}`, mimeType)] : [],
    ),
  ]
}

const imageTypes: Record<string, string> = { jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png" }

function outboundFile(data: Blob | ArrayBuffer | Uint8Array, name: string, mimeType?: string): OutboundFile {
  const type =
    mimeType ?? ((data instanceof Blob && data.type) || imageTypes[name.split(".").at(-1)!.toLowerCase()])
  if (data instanceof Blob) return { name, data: data.type === type ? data : new Blob([data], { type }) }
  return { name, data: new Blob([data instanceof ArrayBuffer ? data : new Uint8Array(data)], { type }) }
}
