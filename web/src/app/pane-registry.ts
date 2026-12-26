/**
 * Which view a pane shows for its destination. The view file
 * (`PaneContent.tsx`) maps each kind to a component; this file decides the
 * kind, so the mapping is tested without a view framework.
 *
 * Built today: `chat` (chat, message, thread: one chat pane, so switching
 * between them reuses the pane), `chatInfo` (its own chunk), `settings` and
 * `empty`. Every other destination gets
 * the `unbuilt` pane, which names the destination plainly and keeps
 * navigation (Back, the sidebar, the address bar) working.
 */

import { destinationChatId } from "@inline/view/features"
import { encodeDestination, type Destination, type DestinationKind } from "@inline/view"

export type PaneViewKind = "chat" | "chatInfo" | "settings" | "account" | "empty" | "unbuilt"

/** Destinations the account panes chunk draws (`account-panes-chunk.ts`). */
const accountKinds: ReadonlySet<DestinationKind> = new Set(["newThread", "createSpace", "invite", "joinSpace", "space", "user"])

const chatKinds: ReadonlySet<DestinationKind> = new Set(["chat", "message", "thread"])

export const paneViewKind = (destination: Destination): PaneViewKind => {
  if (destination.kind === "empty") return "empty"
  if (destination.kind === "settings") return "settings"
  if (destination.kind === "chatInfo") return "chatInfo"
  if (accountKinds.has(destination.kind)) return "account"
  if (chatKinds.has(destination.kind) && destinationChatId(destination) !== undefined) return "chat"
  return "unbuilt"
}

/** The destination as kind `kind`, or undefined: narrows in `<Show>` and `<Match>`. */
export const destinationOf = <K extends Destination["kind"]>(destination: Destination, kind: K) =>
  destination.kind === kind ? (destination as Extract<Destination, { kind: K }>) : undefined

const destinationTitles: Record<DestinationKind, string> = {
  empty: "No chat selected",
  chat: "Chat",
  message: "Message",
  thread: "Thread",
  chatInfo: "Chat Info",
  user: "Profile",
  allChats: "All Chats",
  archived: "Archived Chats",
  newThread: "New Thread",
  createSpace: "Create Space",
  space: "Space",
  settings: "Settings",
  search: "Search",
  signIn: "Sign In",
  joinSpace: "Join Space",
  invite: "Invitation",
}

/** A plain title for a destination, for the unbuilt pane and the window title. */
export const destinationTitle = (destination: Destination): string => destinationTitles[destination.kind]

/**
 * What the unbuilt pane shows about its destination. Invite tokens are
 * credentials, so the path of an invitation is not shown.
 */
export const destinationDescription = (destination: Destination): string => {
  if (destination.kind === "invite") return "/invite/…"
  return encodeDestination(destination)
}
