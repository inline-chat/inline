/**
 * Strings the sidebar shows or announces. English for now and kept out of
 * the views, so a translation layer can replace this file.
 */

import { activityBadge, type SidebarFolder, type SidebarItem, type SidebarMode, type SidebarNode, type SidebarSort } from "@inline/view/features"

/** Counts above 99 show as "99+" (Mac `SidebarUnreadBelowButton`, badges). */
export const badgeText = (count: number): string => (count > 99 ? "99+" : String(count))

export const DRAFT_LABEL = "Draft:"

export const NEW_THREAD_LABEL = "New thread"

export const modeLabels: Record<SidebarMode, string> = {
  inbox: "Open Chats",
  all: "All Chats",
  archived: "Archive",
}

/** What the open chats are ordered by, as the Mac names it. */
export const sortLabels: Record<SidebarSort, string> = { opened: "Opened Time", activity: "Recent Activity" }

/** The lists the view menu offers, in order. */
export const switchModes: readonly SidebarMode[] = ["inbox", "all", "archived"]

/**
 * The row's accessible name: everything the row shows, in reading order,
 * so a screen reader hears the unread state and the draft without visiting
 * the badge.
 */
export const rowLabel = (item: SidebarItem, activity?: string, node?: SidebarNode): string => {
  const parts = [item.title]
  if (item.pinned) parts.push("pinned")
  const badge = activityBadge(item)
  if (badge) parts.push(`unread ${badge}`)
  if (item.unreadCount > 0) parts.push(`${badgeText(item.unreadCount)} unread`)
  else if (item.unreadMark) parts.push("marked unread")
  const preview = item.preview
  // What the preview line shows: someone composing replaces the preview, as on screen.
  if (activity) parts.push(activity)
  else if (preview.kind === "draft") parts.push(`${DRAFT_LABEL} ${preview.text}`)
  else if (preview.kind === "message" && preview.text) parts.push(preview.outgoing ? `You: ${preview.text}` : preview.text)
  return [...parts, ...stateOf(node)].join(", ")
}

/** Whether what is under a row shows, and what waits in it when it does not. */
const stateOf = (node: SidebarNode | undefined): string[] => {
  if (node?.expanded === undefined) return []
  if (node.expanded) return ["expanded"]
  const unread = node.hidden?.unread ?? 0
  return ["collapsed", ...(unread > 0 ? [`${badgeText(unread)} unread ${unread === 1 ? "chat" : "chats"} inside`] : [])]
}

/** What a folder says for a preview. */
export const folderText = (folder: SidebarFolder): string => (folder.count === 0 ? "Empty" : folder.count === 1 ? "1 chat" : `${folder.count} chats`)

export const folderLabel = (folder: SidebarFolder, node: SidebarNode | undefined): string =>
  [folder.title, "folder", ...(folder.pinned ? ["pinned"] : []), folderText(folder).toLowerCase(), ...stateOf(node)].join(", ")

export const unreadBelowLabel = "Jump to unread chats below"

export const unreadBelowValue = (count: number): string => `${badgeText(count)} unread ${count === 1 ? "chat" : "chats"} below`

export type EmptyText = { readonly title: string; readonly body: string }

export const emptyText = (mode: SidebarMode): EmptyText => {
  switch (mode) {
    case "inbox":
      return { title: "No open chats", body: "Chats you open or pin stay here." }
    case "archived":
      return { title: "No archived chats", body: "Archived chats appear here." }
    default:
      return { title: "No chats yet", body: "Start a chat and it appears here." }
  }
}

export const LOADING_LABEL = "Loading chats"
export const LIST_LABEL = "Chats"
