/**
 * The delivery state glyph beside an own message's time. Mac:
 * `Views/Message/MessageTimeAndState.swift` draws a clock while sending, a
 * checkmark once sent, and "Failed" with a warning triangle instead of the
 * time when it failed, for outgoing messages only.
 *
 * The web adds `uncertain` (the request was in flight when the connection
 * dropped). It must look neither failed nor delivered: a dotted circle, in
 * the muted tone of `sending`, with its own label.
 */

import type { MessageRow, MessageState } from "@inline/core-protocol"

export type StateGlyph = "clock" | "check" | "warning" | "unknown"

export type StatePresentation = {
  readonly state: MessageState
  readonly glyph: StateGlyph
  /** Accessible name and tooltip. */
  readonly label: string
  /** Stands where the time would be. */
  readonly insteadOfTime?: string
  readonly tone: "muted" | "danger"
}

const presentations: Record<MessageState, StatePresentation> = {
  sending: { state: "sending", glyph: "clock", label: "Sending", tone: "muted" },
  sent: { state: "sent", glyph: "check", label: "Sent", tone: "muted" },
  failed: { state: "failed", glyph: "warning", label: "Failed to send", insteadOfTime: "Failed", tone: "danger" },
  uncertain: { state: "uncertain", glyph: "unknown", label: "Not confirmed yet", tone: "muted" },
}

/**
 * The glyph for a message, or undefined for messages from others, which
 * show no state. An unknown state value (a newer core) reads as uncertain,
 * never as delivered or failed.
 */
export const statePresentation = (state: MessageState, out: boolean): StatePresentation | undefined => {
  if (!out) return undefined
  return presentations[state] ?? presentations.uncertain
}

/** The state a message shows: one whose edit waits for the connection is on its way again. */
export const shownState = (message: Pick<MessageRow, "state" | "editWaiting">): MessageState =>
  message.editWaiting ? "sending" : message.state

/**
 * The sign at the end of an own message in the minimal style (Mac
 * `MinimalSendStatusView`): that it is on its way, then for a moment that it
 * was sent, which only a row that saw it on its way says. One that failed
 * says so in place of its time.
 */
export const nextSign = (previous: StatePresentation | undefined, next: StatePresentation | undefined): StatePresentation | undefined =>
  next?.glyph === "warning" || (next?.glyph === "check" && !previous) ? undefined : next
