/**
 * What a message's menu and hover buttons and a chat's menu in the sidebar
 * offer, over the session's `SessionActions`. Set, order and shortcuts follow
 * the Mac app (`InlineMac/Views/Message/MessageView.swift` `createMessageMenu`,
 * `Features/Sidebar/Collection/SidebarNativeRowView.swift`).
 *
 * What an action does is in `session-actions.ts`, which the keyboard commands
 * run too.
 */

import type { ChatRow, Intent, MessageRow, MessageRowId } from "@inline/core-protocol"
import { messageAbilities } from "./message-abilities"
import { messageCommandIds, targetOf, type MessageRowAction, type SessionActions, type SidebarRowAction } from "./session-actions"
import { activityBadge, type SidebarFolder, type SidebarItem, type SidebarMenuItem, type SidebarModel } from "./sidebar-model"

/** `text` as composer quote lines: "> " before each line, ">" for an empty one, a newline after (Mac `MessageMarkdown.quoteLines`). */
export const quoteLines = (text: string): string =>
  `${text
    .split(/\r?\n/)
    .map((line) => (line.length === 0 ? ">" : `> ${line}`))
    .join("\n")}\n`

/** The Mac's names for saving a message's media (`MessageView` menu). A nudge has nothing to save. */
const SAVE_LABELS: Partial<Record<NonNullable<MessageRow["media"]>["kind"], string>> = {
  photo: "Save Image",
  video: "Save Video",
  voice: "Save Audio",
  document: "Save File",
}

/** A dialog's notification modes in the Mac's order and words (`DialogNotificationSettingSelection`); absent is Default. */
export const SIDEBAR_NOTIFICATION_MODES: readonly { readonly mode: "default" | "all" | "mentions" | "none"; readonly label: string }[] = [
  { mode: "default", label: "Default" },
  { mode: "all", label: "All" },
  { mode: "mentions", label: "Mentions" },
  { mode: "none", label: "None" },
]

/**
 * A message row's actions in menu order, in the shape the row views take
 * (`MessageActionsController`'s `actionsFor`). Reads the row and the hooks
 * tracked, so a menu built in a computed follows them.
 *
 * Order (Mac `createMessageMenu`): Copy Selected Text while some of it is
 * selected; Reply, Quote, Reply in Thread or Open
 * Thread, Edit, Add Reaction…, Ack; Forward…, Pin; Copy Message Link, Copy
 * Text, Copy Image, Save; Select, Resend, Remove
 * Link Preview, then Cancel or Delete. Only what
 * applies to the row is listed: a message still sending has Copy Text and
 * Cancel; a failed one Copy Text, Resend and Delete.
 */
export const messageRowActions = (session: SessionActions, rowId: MessageRowId): readonly MessageRowAction[] => {
  const { store, viewerId } = session.lists
  const row = store.row("message", rowId).get()
  if (!row) return []
  const target = targetOf(row)
  const hooks = session.lists.hooks.get()
  const abilities = messageAbilities(row, viewerId)
  const resident = session.lists.resident(target.chatId)
  const actions: MessageRowAction[] = []
  const add = (action: Omit<MessageRowAction, "shortcut"> & { command?: string }) => {
    const { command, ...rest } = action
    const shortcut = command ? session.lists.shortcut(command) : undefined
    actions.push({ ...rest, ...(shortcut ? { shortcut } : {}) })
  }
  // Read as the menu is built: opening it may move the selection.
  const selection = hooks.selection?.(target)
  if (selection) {
    add({ id: "copySelection", label: "Copy Selected Text", icon: "copy", group: "selection", enabled: true, command: messageCommandIds.copyText, run: selection.copy })
  }
  if (abilities.reply && hooks.reply) {
    add({ id: "reply", label: "Reply", icon: "reply", group: "reply", enabled: true, command: messageCommandIds.reply, run: () => session.reply(target) })
  }
  const quoted = abilities.reply && hooks.quote && target.messageId !== undefined ? selection?.text : undefined
  if (quoted) {
    add({ id: "quote", label: "Quote", icon: "reply", group: "reply", enabled: true, run: () => hooks.quote?.(target, quoteLines(quoted)) })
  }
  if (abilities.reply && hooks.open && target.messageId !== undefined && row.service === undefined) {
    add({
      id: "replyThread",
      label: row.replies ? "Open Thread" : "Reply in Thread",
      icon: "replyInThread",
      group: "reply",
      quick: true,
      enabled: true,
      run: () => void session.replyInThread(target),
    })
  }
  if (abilities.edit && hooks.edit) {
    add({ id: "edit", label: "Edit", icon: "edit", group: "reply", enabled: true, command: messageCommandIds.edit, run: () => session.editMessage(target) })
  }
  if (abilities.react && hooks.openReactionPicker) {
    add({
      id: "react",
      label: "Add Reaction…",
      icon: "react",
      group: "reply",
      quick: true,
      enabled: resident,
      run: (invocation) => session.openReactionPicker(target, invocation.anchor, invocation.button),
    })
  }
  if (abilities.ack) {
    add({ id: "ack", label: row.acks?.mine ? "Remove Ack" : "Ack", group: "reply", enabled: resident, run: () => void session.toggleAck(target) })
  }
  if (hooks.forward && target.messageId !== undefined && row.service === undefined && row.state === "sent") {
    add({ id: "forward", label: "Forward…", group: "copy", enabled: true, run: () => hooks.forward?.(target) })
  }
  if (target.messageId !== undefined && row.service === undefined && row.state === "sent") {
    const pinned = (store.row("chat", target.chatId).get() as ChatRow | undefined)?.pinnedMessageIds?.includes(target.messageId) ?? false
    const messageId = target.messageId
    add({
      id: "pin",
      label: pinned ? "Unpin" : "Pin",
      group: "copy",
      enabled: true,
      run: () =>
        void session.lists.intent(
          { kind: "pinMessage", chatId: target.chatId, messageId, unpin: pinned },
          pinned ? "unpin the message" : "pin the message",
        ),
    })
  }
  if (abilities.copyLink && hooks.copyLink) {
    add({ id: "copyLink", label: "Copy Message Link", icon: "copyLink", group: "copy", enabled: true, run: () => session.copyLink(target) })
  }
  if (abilities.copyText && hooks.copyText) {
    add({ id: "copyText", label: "Copy Text", icon: "copy", group: "copy", enabled: true, ...(selection ? {} : { command: messageCommandIds.copyText }), run: () => session.copyText(target) })
  }
  const media = target.messageId !== undefined && row.state === "sent" ? row.media : undefined
  if (media?.kind === "photo" && hooks.copyImage) {
    add({ id: "copyImage", label: "Copy Image", icon: "copy", group: "copy", enabled: true, run: () => hooks.copyImage?.(target) })
  }
  const saveLabel = media ? SAVE_LABELS[media.kind] : undefined
  if (saveLabel && hooks.saveMedia) {
    add({ id: "saveMedia", label: saveLabel, group: "copy", enabled: true, run: () => hooks.saveMedia?.(target) })
  }
  if (hooks.select && target.messageId !== undefined && row.service === undefined && row.state === "sent") {
    add({ id: "select", label: "Select", group: "state", enabled: true, run: () => hooks.select?.(target) })
  }
  if (abilities.resend) {
    add({ id: "resend", label: "Resend", icon: "resend", group: "state", enabled: resident, run: () => void session.resend(target) })
  }
  // The viewer's own, once the server has numbered it (Mac `URLPreviewAttachmentView.canRemovePreview`).
  const preview = row.out && row.state === "sent" ? row.attachments?.find((entry) => entry.kind === "urlPreview" && entry.id !== "0") : undefined
  if (preview && target.messageId !== undefined) {
    const removal = { kind: "removeLinkPreview", chatId: target.chatId, messageId: target.messageId, attachmentId: preview.id } as const
    add({
      id: "removeLinkPreview",
      label: "Remove Link Preview",
      icon: "delete",
      group: "state",
      enabled: true,
      run: () => void session.lists.intent(removal, "remove the link preview"),
    })
  }
  if (abilities.cancel) {
    add({ id: "cancel", label: "Cancel", icon: "delete", group: "state", enabled: resident, command: messageCommandIds.delete, run: () => void session.delete(target) })
  } else if (abilities.delete) {
    add({
      id: "delete",
      label: "Delete",
      icon: "delete",
      group: "state",
      destructive: true,
      enabled: resident,
      command: messageCommandIds.delete,
      run: () => void session.delete(target),
    })
  }
  return actions
}

/**
 * A sidebar row's basic menu (Mac `SidebarNativeRowView`): for a temporary
 * row Close from Sidebar and Keep in Sidebar; otherwise Pin or Unpin, Mark
 * as Read or Mark as Unread, Close from Sidebar (when open), Archive or
 * Unarchive, then the dialog's settings: Notifications ▸ Default, All,
 * Mentions, None (radio, the current mode checked: `setDialogNotifications`)
 * and, for a thread, Follow Thread or Unfollow Thread (`setDialogFollow`);
 * then, each with its hook, Open in New Tab, Copy Link and, for a thread,
 * Rename Thread. Each maps to the dialog intent of the same name; refusals
 * go to `notify`. `threads`: the ones below the row, which are closed with it.
 */
export const sidebarRowActions = (session: SessionActions, item: SidebarMenuItem, threads: () => readonly SidebarItem[] = () => []): readonly SidebarRowAction[] => {
  const { hooks: live, intent: send } = session.lists
  const hooks = live.get()
  const chatId = item.chatId
  const actions: SidebarRowAction[] = []
  const intent = (what: string, value: Intent) => () => void send(value, what)
  const close = {
    id: "close",
    label: "Close from Sidebar",
    run: () => {
      const below = threads().filter((thread) => !thread.temporary)
      // Leave the chat first when it is on screen (the Mac does): selected, it would stay in the list as a temporary row.
      if (item.selected || below.some((thread) => thread.selected)) live.peek().open?.({ kind: "empty" })
      if (item.temporary !== true) session.closeChats([chatId, ...below.map((thread) => thread.chatId)])
    },
  }
  if (item.temporary === true) {
    actions.push(close)
    actions.push({ kind: "separator", id: "temporary" })
    actions.push({ id: "keep", label: "Keep in Sidebar", run: intent("keep the chat", { kind: "setDialogOpen", chatId, open: true }) })
  } else {
    actions.push({
      id: "pin",
      label: item.pinned ? "Unpin" : "Pin",
      run: intent(item.pinned ? "unpin the chat" : "pin the chat", { kind: "setDialogPinned", chatId, pinned: !item.pinned }),
    })
    actions.push(
      item.hasUnread || activityBadge(item)
        ? { id: "read", label: "Mark as Read", run: intent("mark the chat read", { kind: "readAll", chatId }) }
        : { id: "read", label: "Mark as Unread", run: intent("mark the chat unread", { kind: "markUnread", chatId }) },
    )
    if (item.open !== false) actions.push(close)
    const archived = item.archived === true
    actions.push({
      id: "archive",
      label: archived ? "Unarchive" : "Archive",
      run: () => session.archiveChat(chatId, !archived),
    })
    actions.push({ kind: "separator", id: "settings" })
    const current = item.notificationMode ?? "default"
    actions.push({
      kind: "submenu",
      id: "notifications",
      label: "Notifications",
      actions: SIDEBAR_NOTIFICATION_MODES.map(({ mode, label }) => ({
        kind: "radio" as const,
        id: `notifications-${mode}`,
        label,
        checked: current === mode,
        run: intent("change the chat's notifications", { kind: "setDialogNotifications", chatId, mode }),
      })),
    })
    // Threads only: a direct message cannot be followed (the Mac shows Follow for threads).
    if (item.peerUserId === undefined) {
      const following = item.followMode === "following"
      actions.push({
        id: "follow",
        label: following ? "Unfollow Thread" : "Follow Thread",
        run: () => void session.followThread(chatId, !following),
      })
    }
  }
  const destination = { kind: "chat", chatId } as const
  const more: SidebarRowAction[] = []
  if (hooks.open) more.push({ id: "newTab", label: "Open in New Tab", run: () => live.peek().open?.(destination, "newTab") })
  if (hooks.copyLink) more.push({ id: "copyLink", label: "Copy Link", run: () => live.peek().copyLink?.(destination) })
  if (hooks.renameThread && item.peerUserId === undefined) {
    more.push({ id: "rename", label: "Rename Thread…", run: () => session.renameThread(chatId) })
  }
  return more.length > 0 ? [...actions, { kind: "separator", id: "link" }, ...more] : actions
}

/** A chat's menu in the sidebar's list: `sidebarRowActions`, and the folders it can go to. */
export const sidebarChatActions = (session: SessionActions, sidebar: SidebarModel, item: SidebarItem): readonly SidebarRowAction[] => {
  const actions = sidebarRowActions(session, item, () => sidebar.under(item.key))
  const folders = item.temporary ? undefined : sidebar.foldersFor(item.key)
  if (!folders) return actions
  const { current, others } = folders
  // Pinned, it would be out of its folder.
  const own = current ? actions.filter((action) => action.id !== "pin") : actions
  const into = others.map((folder): SidebarRowAction => ({
    id: `folder-${folder.id}`,
    label: folder.emoji ? `${folder.emoji} ${folder.title}` : folder.title,
    run: () => void session.moveInSidebar(item.chatId, { pinned: folder.pinned, folderId: folder.id }),
  }))
  const folder: SidebarRowAction[] = [
    {
      kind: "submenu",
      id: "folder",
      label: "Move to Folder",
      actions: [
        ...into,
        ...(into.length > 0 ? [{ kind: "separator" as const, id: "folders" }] : []),
        { id: "newFolder", label: "New Folder", run: () => session.createFolderWith(item) },
      ],
    },
  ]
  if (current) {
    folder.push({
      id: "leaveFolder",
      label: "Remove from Folder",
      run: () => void session.moveInSidebar(item.chatId, sidebar.placeOutOf(current)),
    })
  }
  const settings = own.findIndex((action) => action.kind === "separator")
  return [...own.slice(0, settings), { kind: "separator", id: "folderPart" }, ...folder, ...own.slice(settings)]
}

/** A folder's menu (the Mac's). */
export const sidebarFolderActions = (session: SessionActions, sidebar: SidebarModel, folder: SidebarFolder): readonly SidebarRowAction[] => {
  const { hooks } = session.lists
  const edit = hooks.get().editFolder
  const unread = sidebar.under(folder.key).filter((item) => item.hasUnread || activityBadge(item))
  const remove = (closeChats: boolean) => () => {
    const chatIds = sidebar.chatsIn(folder.key)
    const shown = sidebar.selectedChatId.peek()
    // As when a chat is closed: the one on screen first.
    if (closeChats && shown !== undefined && chatIds.includes(shown)) hooks.peek().open?.({ kind: "empty" })
    session.removeFolder(folder, chatIds, closeChats)
  }
  return [
    { id: "pin", label: folder.pinned ? "Unpin" : "Pin", run: () => void session.moveInSidebar({ folderId: folder.id }, { pinned: !folder.pinned }) },
    ...(edit
      ? [
          { id: "rename", label: "Rename Folder…", run: () => hooks.peek().editFolder?.(folder) },
          { id: "emoji", label: "Change Emoji…", run: () => hooks.peek().editFolder?.(folder, true) },
        ]
      : []),
    { kind: "separator", id: "readPart" },
    {
      id: "read",
      label: "Mark All as Read",
      enabled: unread.length > 0,
      run: () => {
        for (const { chatId } of unread) void session.lists.intent({ kind: "readAll", chatId }, "mark the chat read")
      },
    },
    { kind: "separator", id: "removePart" },
    ...(folder.count === 0
      ? [{ id: "delete", label: "Delete Folder", run: remove(false) }]
      : [
          { id: "ungroup", label: "Ungroup (Keep Chats)", run: remove(false) },
          { id: "close", label: "Close Folder and Chats", run: remove(true) },
        ]),
  ]
}
