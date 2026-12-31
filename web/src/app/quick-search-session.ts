/**
 * Quick Search for one session with the core's sources: this device's
 * messages (`searchMessages`), the server's (`searchAllMessages`) and its
 * people (`searchUsers`).
 * Part of the Quick Search chunk (`quick-search-chunk.ts`); no view code, so
 * tests use it directly.
 *
 * A person with no direct chat yet gets one (`openDirectChat`), and
 * "New thread" in a space makes the thread with the typed title
 * (`createThread`); on a refusal the profile or the New Thread page opens.
 */

import type { SpaceID } from "@inline/ids"
import { computed } from "@inline/reactive"
import { actionHandle, type AccountSession, type ActionNotice } from "@inline/view/features"
import { createCoreAllMessagesSource, createCoreMessageSource, createCoreRemoteSource } from "../features/quick-search/core-sources"
import { wireQuickSearch, type QuickSearchWiring, type QuickSearchWiringOptions } from "../features/quick-search/wiring"
import { openPerson } from "./open-person"
import { touchFirst } from "./touch"

const listsCommands = computed(() => !touchFirst.get())

/** Opens the thread once the server has made it. When it will not, `refused` gets the reason and New Thread opens for another title. */
export const createThread = async (session: AccountSession, spaceId: SpaceID, title: string, refused?: (notice: ActionNotice) => void) => {
  const { client, intents, workspace } = session
  const from = workspace.focusedDestination.peek()
  const asked = actionHandle(client.intent({ kind: "createThread", title, spaceId }), "create the thread", { store: client.store, tracker: intents })
  const outcome = await asked.outcome
  if (outcome.status !== "confirmed") refused?.(outcome.notice)
  // Gone elsewhere meanwhile: a thread that was made is in the sidebar, and what is on screen stays.
  if (workspace.focusedDestination.peek() !== from) return
  const chatId = outcome.status === "confirmed" ? outcome.created?.chatId : undefined
  workspace.open(chatId !== undefined ? { kind: "chat", chatId } : { kind: "newThread", spaceId })
}

export const wireSessionQuickSearch = (
  session: AccountSession,
  { refused, ...options }: Omit<QuickSearchWiringOptions, "messages" | "remote" | "allMessages"> & { readonly refused?: (notice: ActionNotice) => void },
): QuickSearchWiring =>
  wireQuickSearch(session, {
    openUser: (userId, intent) => void openPerson(session, userId, intent),
    createThread: (spaceId, title) => {
      const trimmed = title.trim()
      if (trimmed) void createThread(session, spaceId, trimmed, refused)
      else session.workspace.open({ kind: "newThread", spaceId })
    },
    listsCommands,
    ...options,
    messages: createCoreMessageSource({ client: session.client, coreResource: session.coreResource }),
    remote: createCoreRemoteSource({ client: session.client }),
    allMessages: createCoreAllMessagesSource({ client: session.client }),
  })
