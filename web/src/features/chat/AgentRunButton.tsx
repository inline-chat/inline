/**
 * The round stop button beside the field while an agent's turn runs in the
 * chat (Mac `ComposeAgentRunButton`). Sending stays available: a message to a
 * working agent steers it.
 */

import type { AgentWork, AgentWorkResource, MessageRow, UserRow } from "@inline/core-protocol"
import type { ComposerController } from "@inline/composer"
import { receivedMessageRowId, rowKey } from "@inline/core-protocol"
import type { ChatID, UserID } from "@inline/ids"
import { signal } from "@inline/reactive"
import { createModel } from "@inline/reactive/solid"
import { IconButton } from "@inline/ui/solid"
import { color } from "@inline/ui/tokens/color.stylex"
import { actionHandle, type AccountSession } from "@inline/view/features"
import * as stylex from "@stylexjs/stylex"
import { Show } from "solid-js"
import { composerSideButton } from "../composer/ComposerView"
import { answerToast } from "./bot-answer"
import type { ContentToast } from "./chat-content"
import { noticeToast } from "./content-handlers"

/** The agent Stop is for: the one the draft is for (it mentions it, or answers it), else the first at work. */
export const agentToStop = (work: readonly AgentWork[], draftFor: readonly UserID[]): AgentWork | undefined =>
  draftFor.map((userId) => work.find(({ botUserId }) => botUserId === userId)).find((found) => found !== undefined) ?? work[0]

export function AgentRunButton(props: {
  session: AccountSession
  chatId: ChatID
  composer: ComposerController
  focusComposer: () => void
  toast: (toast: ContentToast) => void
  openExternal: (url: string) => void
}) {
  // The chat's view is keyed by the chat: all of these are fixed for its life.
  const { client, intents } = props.session
  const model = createModel(() => {
    const subscription = client.subscribe({ kind: "agentWork", chatId: props.chatId })
    /** The session a stop was sent to, until the server answered. */
    const asked = signal<string | undefined>(undefined)
    return { subscription, asked, dispose: () => subscription.unsubscribe() }
  })
  const work = () => {
    const resource = model.subscription.resource.get()
    const list = resource?.kind === "agentWork" ? (resource as AgentWorkResource).work : []
    if (list.length < 2) return list[0]
    const mentioned = props.composer.doc.get().entities.flatMap((entity) => (entity.type === "mention" && entity.userId ? [entity.userId] : []))
    const reply = props.composer.reply.get()
    const answered = reply
      ? (client.store.row("message", receivedMessageRowId(props.chatId, reply.messageId)).get() as MessageRow | undefined)?.fromId
      : undefined
    return agentToStop(list, answered ? [...mentioned, answered] : mentioned)
  }
  const name = (agent: AgentWork) =>
    (client.store.rowByKey(rowKey("user", agent.botUserId)).get() as UserRow | undefined)?.firstName || "Agent"
  const stopping = (agent: AgentWork) => agent.state === "stopping" || model.asked.get() === agent.sessionId
  const stop = async (agent: AgentWork) => {
    if (stopping(agent)) return
    model.asked.set(agent.sessionId)
    const pressedAt = Date.now()
    const outcome = await actionHandle(client.intent({ kind: "stopAgent", chatId: props.chatId, sessionId: agent.sessionId }), "stop the agent", {
      store: client.store,
      tracker: intents,
    }).outcome
    if (model.asked.peek() === agent.sessionId) model.asked.set(undefined)
    if (outcome.status !== "confirmed") props.toast(noticeToast(outcome.notice))
    else {
      const toast = outcome.answer && answerToast(outcome.answer, props.openExternal, pressedAt)
      if (toast) props.toast(toast)
    }
  }
  return (
    <Show when={work()}>
      {(agent) => (
        <IconButton
          label={stopping(agent()) ? `Stopping ${name(agent())}…` : `Stop ${name(agent())}`}
          description="Sending a message still works; it steers the turn."
          icon={<StopIcon />}
          // aria-disabled, not disabled: a disabled button drops the keyboard focus it was pressed with.
          aria-disabled={stopping(agent()) ? "true" : "false"}
          onClick={(event) => {
            void stop(agent())
            // Pressed with the keyboard: the button leaves with the turn, the focus stays in the composer.
            if (event.currentTarget.ownerDocument.activeElement === event.currentTarget) props.focusComposer()
          }}
          style={[composerSideButton, styles.stop, stopping(agent()) && styles.stopping]}
        />
      )}
    </Show>
  )
}

/** The Mac's `stop.fill`, a third of the button. */
function StopIcon() {
  return (
    <svg width={12} height={12} viewBox="0 0 12 12" fill="currentColor" aria-hidden="true">
      <rect x={0.75} y={0.75} width={10.5} height={10.5} rx={2.25} />
    </svg>
  )
}

const styles = stylex.create({
  stop: { color: color.secondaryLabel },
  stopping: { color: color.tertiaryLabel, cursor: "default" },
})
