/**
 * Open the viewer's chat with a person (a mention, a Quick Search row): the
 * one on this device at once, a new one once the server made it. Where there
 * is none to open (offline, a refusal, no answer soon) the person's profile
 * opens instead. Part of the content and Quick Search chunks: nothing before
 * the first paint needs it.
 */

import type { UserID } from "@inline/ids"
import type { OpenIntent } from "@inline/view"
import { actionHandle, type AccountSession } from "@inline/view/features"

/** A click must not open something long after it. */
const WAIT_MS = 2_000

export const openPerson = async (session: AccountSession, userId: UserID, intent: OpenIntent = "here"): Promise<void> => {
  const { client, intents, workspace } = session
  const from = workspace.focusedDestination.peek()
  const asked = actionHandle(client.intent({ kind: "openDirectChat", userId }), "open the chat", { store: client.store, tracker: intents })
  const outcome = await Promise.race([asked.outcome, new Promise<undefined>((resolve) => setTimeout(resolve, WAIT_MS))])
  // Gone elsewhere while the server made the chat: it is in the sidebar, and what is on screen stays.
  if (workspace.focusedDestination.peek() !== from) return
  const chatId = outcome?.status === "confirmed" ? outcome.created?.chatId : undefined
  workspace.open(chatId !== undefined ? { kind: "chat", chatId } : { kind: "user", userId }, { intent })
}
