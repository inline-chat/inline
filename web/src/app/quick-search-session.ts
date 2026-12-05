/**
 * Quick Search for one session with the core's sources: local messages
 * (`searchMessages`) and server people (`searchUsers`). Server message
 * search covers one chat only, so it is find in chat's second source, not
 * Quick Search's. Part of the Quick Search chunk (`quick-search-chunk.ts`);
 * no view code, so tests use it directly.
 *
 * A person with no direct chat yet gets one (`openDirectChat`), and
 * "New thread" in a space makes the thread with the typed title
 * (`createThread`); on a refusal the profile or the New Thread page opens.
 */

import type { Intent } from "@inline/core-protocol"
import { actionHandle, type AccountSession, type ActionOutcome } from "@inline/view/features"
import { createCoreMessageSource, createCoreRemoteSource } from "../features/quick-search/core-sources"
import { wireQuickSearch, type QuickSearchWiring, type QuickSearchWiringOptions } from "../features/quick-search/wiring"

const run = (session: AccountSession, intent: Intent, what: string): Promise<ActionOutcome> =>
  actionHandle(session.client.intent(intent), what, { store: session.client.store, tracker: session.intents }).outcome

export const wireSessionQuickSearch = (
  session: AccountSession,
  options: Omit<QuickSearchWiringOptions, "messages" | "remote">,
): QuickSearchWiring =>
  wireQuickSearch(session, {
    openUser: (userId, intent) => {
      void run(session, { kind: "openDirectChat", userId }, "open the chat").then((outcome) => {
        const chatId = outcome.status === "confirmed" ? outcome.created?.chatId : undefined
        if (chatId !== undefined) session.workspace.open({ kind: "chat", chatId }, { intent })
        else session.workspace.open({ kind: "user", userId }, { intent })
      })
    },
    createThread: (spaceId, title) => {
      const trimmed = title.trim()
      if (!trimmed) {
        session.workspace.open({ kind: "newThread", spaceId })
        return
      }
      void run(session, { kind: "createThread", title: trimmed, spaceId }, "create the thread").then((outcome) => {
        const chatId = outcome.status === "confirmed" ? outcome.created?.chatId : undefined
        if (chatId !== undefined) session.workspace.open({ kind: "chat", chatId })
        else session.workspace.open({ kind: "newThread", spaceId })
      })
    },
    ...options,
    messages: createCoreMessageSource({ client: session.client, coreResource: session.coreResource }),
    remote: createCoreRemoteSource({ client: session.client }),
  })
