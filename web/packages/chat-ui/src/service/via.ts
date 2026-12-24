/**
 * "Sent via" beside a message's time. Mac wording
 * (`InlineKit/Models/MessageViaPresentation.swift`). Names are resolved by the
 * caller. On its own: the rows on the first frame need it, and nothing else
 * of what stands above a message's content.
 */

import type { ViaInfo } from "@inline/core-protocol"
import type { UserID } from "@inline/ids"

export type ViaModel = {
  /** "Sent via Claude Code". */
  readonly label: string
  /** "Ada sent this using Claude Code, an AI agent." */
  readonly tooltip: string
  readonly name: string
  /** The bot's avatar, or the agent's badge (`app` is the known agent ID). */
  readonly badge: { readonly kind: "bot"; readonly userId: UserID } | { readonly kind: "app"; readonly app: string }
}

/**
 * `botName` is the bot's current short name when known (it wins over the
 * name the message was sent with); `sender` defaults to "The sender".
 */
export const viaModel = (via: ViaInfo, names: { botName?: string; sender?: string } = {}): ViaModel => {
  const sender = names.sender?.trim() || "The sender"
  if (via.kind === "bot") {
    const name = names.botName?.trim() || via.name?.trim() || "a bot"
    return {
      label: `Sent via ${name}`,
      tooltip: `${sender} sent this using their bot ${name}.`,
      name,
      badge: { kind: "bot", userId: via.botUserId },
    }
  }
  const app = via.app.trim() || "agent"
  const sentName = via.name?.trim()
  const unnamed = app === "agent" && !sentName
  const name = unnamed ? "an AI agent" : (sentName ?? app)
  return {
    label: `Sent via ${name}`,
    tooltip: unnamed ? `${sender} sent this using an AI agent.` : `${sender} sent this using ${name}, an AI agent.`,
    name,
    badge: { kind: "app", app },
  }
}
