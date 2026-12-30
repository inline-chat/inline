/**
 * Which view a pane shows for its destination. The view file
 * (`PaneArea.tsx`) maps each kind to a component; this file decides the
 * kind, so the mapping is tested without a view framework.
 *
 * `chat` is one pane for a chat, a message and a thread, so switching between
 * them reuses it. `start` is one for the start page, where nothing is open,
 * and New Thread: both write a new thread. An address of a list, a search or
 * signing in shows nothing itself: `ShellModel` goes to what it names.
 */

import { destinationChatId } from "@inline/view/features"
import { type Destination, type DestinationKind } from "@inline/view"

export type PaneViewKind = "chat" | "chatInfo" | "settings" | "account" | "start"

/** Destinations the account panes chunk draws (`account-panes-chunk.ts`). */
const accountKinds: ReadonlySet<DestinationKind> = new Set(["createSpace", "invite", "joinSpace", "space", "user"])

const chatKinds: ReadonlySet<DestinationKind> = new Set(["chat", "message", "thread"])

export const paneViewKind = (destination: Destination): PaneViewKind => {
  if (destination.kind === "settings") return "settings"
  if (destination.kind === "chatInfo") return "chatInfo"
  if (accountKinds.has(destination.kind)) return "account"
  if (chatKinds.has(destination.kind) && destinationChatId(destination) !== undefined) return "chat"
  return "start"
}

/** The destination as kind `kind`, or undefined: narrows in `<Show>` and `<Match>`. */
export const destinationOf = <K extends Destination["kind"]>(destination: Destination, kind: K) =>
  destination.kind === kind ? (destination as Extract<Destination, { kind: K }>) : undefined

const destinationTitles: Record<DestinationKind, string> = {
  empty: "Start",
  chat: "Chat",
  message: "Message",
  thread: "Thread",
  chatInfo: "Chat Info",
  user: "Profile",
  allChats: "All Chats",
  archived: "Archived Chats",
  newThread: "New Thread",
  createSpace: "Create or Join a Space",
  space: "Space",
  settings: "Settings",
  search: "Search",
  signIn: "Sign In",
  joinSpace: "Join Space",
  invite: "Invitation",
}

/** A plain title for a destination, for its page's strip and the window title. */
export const destinationTitle = (destination: Destination): string => destinationTitles[destination.kind]
