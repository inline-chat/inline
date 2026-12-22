import { Method, type InlineSdkClient } from "@inline-chat/realtime-sdk"
import { questionGatewayRuntime } from "openclaw/plugin-sdk/question-gateway-runtime"
import type { OpenClawConfig } from "openclaw/plugin-sdk/core"
import { INLINE_SYSTEM_ACTION_PREFIX } from "./message-actions.js"
import { buildChatPeer } from "./monitor-shared.js"

export type InlineQuestionAction = { questionId: string; optionIndex: number }

/** Callback data for one choice of the host's `ask_user` question. */
export function encodeInlineQuestionAction(action: InlineQuestionAction): string | undefined {
  const value = `inlq1:${action.questionId}:${action.optionIndex}`
  return parseInlineQuestionAction(value) ? value : undefined
}

function parseInlineQuestionAction(value: string): InlineQuestionAction | null {
  const match = /^inlq1:(ask_[a-f0-9]{32}):([0-3])$/u.exec(value)
  return match?.[1] && match[2] ? { questionId: match[1], optionIndex: Number(match[2]) } : null
}

/** Only buttons this adapter made itself count; an agent's own callback data stays opaque. */
export function decodeInlineQuestionAction(event: { actionId: string; data: Uint8Array }): InlineQuestionAction | null {
  if (!event.actionId.startsWith(INLINE_SYSTEM_ACTION_PREFIX)) return null
  return parseInlineQuestionAction(new TextDecoder().decode(event.data))
}

type ResolveOptionParams = Parameters<typeof questionGatewayRuntime.resolveOption>[0]

/** Submits a pressed choice and returns the short text to show the person who pressed it. */
export async function answerInlineQuestion(params: {
  action: InlineQuestionAction
  cfg: OpenClawConfig
  accountId: string
  senderId: string
}): Promise<string> {
  try {
    const result = await questionGatewayRuntime.resolveOption({
      cfg: params.cfg,
      questionId: params.action.questionId,
      optionIndex: params.action.optionIndex,
      senderId: params.senderId,
      clientDisplayName: `Inline question (${params.accountId})`,
      // Newer hosts check the presser against the person who started the turn;
      // the oldest supported host ignores both fields and has no types for them.
      version: 2,
      caller: { channelId: "inline", accountId: params.accountId, senderId: params.senderId },
    } as ResolveOptionParams) as { status: string }
    if (result.status === "answered") return "Answer submitted."
    if (result.status === "denied") return "Only the person who started this turn can answer this question."
    return "This question is no longer open."
  } catch {
    return "Could not submit this answer."
  }
}

/** Once the question is settled, its message loses the buttons and says how it ended. */
export function registerInlineQuestionDelivery(params: {
  questionId: string
  accountId: string
  chatId: bigint
  messageId: bigint
  text: string
  parseMarkdown: boolean
  /** A question that takes only a typed answer has nothing to remove. */
  hasButtons: boolean
  onSettled?: () => void
  withClient: (edit: (client: Pick<InlineSdkClient, "invokeRaw">) => Promise<void>) => Promise<void>
}): void {
  questionGatewayRuntime.registerChannelDelivery({
    questionId: params.questionId,
    deliveryId: `inline:${params.accountId}:${String(params.chatId)}:${String(params.messageId)}`,
    finalize: async (statusLine) => {
      params.onSettled?.()
      if (!params.hasButtons) return
      await params.withClient(async (client) => {
        await client.invokeRaw(Method.EDIT_MESSAGE, {
          oneofKind: "editMessage",
          editMessage: {
            messageId: params.messageId,
            peerId: buildChatPeer(params.chatId),
            text: `${params.text}\n\n${statusLine}`,
            parseMarkdown: params.parseMarkdown,
            actions: { rows: [] },
          },
        })
      })
    },
  })
}
