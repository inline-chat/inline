/**
 * Shows a notification for each new incoming message
 * (Mac `MacNotifications`).
 *
 * - Source: the core's `newMessages` query, subscribed for the controller's
 *   life. The core lists only messages that arrived live or by a catch-up
 *   page, first inserted, incoming, not silent, unread and at most 120 s old
 *   (`NEW_MESSAGES_RULE`), each with its chat, dialog and sender rows, so a
 *   chat that is not open anywhere notifies too. The list is append-only and
 *   bounded; entries are handled once, by key and by tag, so a list replayed
 *   after a resync does not notify twice.
 * - Decision: `messageNotificationFacts` (view) into `decideMessageNotification`
 *   (platform), with the chat's `notificationMode` (its own dialog's, else the
 *   nearest parent chat's), the row's `mentioned` and `silent`, and the
 *   policy's own freshness limit as a second guard. Only the leader context
 *   shows, so two tabs never show the same message; every context still marks
 *   entries as handled so a new leader starts current.
 * - Off (`enabled`, the switch in Settings): a message is still marked as
 *   handled, so that turning it on brings no old ones, but none is shown, and
 *   what is on screen closes. What came of a pressed button is still said.
 * - Reply to a message that is not on the device, in a chat that notifies for
 *   mentions: whether it is for the user is not known yet. The core asks for
 *   that message (`newMessages`), and the decision waits for it, at most
 *   `AUTHOR_WAIT_MS`. Only this one waits.
 * - Reactions to the user's messages: the core's `newReactions` query, handled
 *   the same way (Mac `scheduleReactionNotification`). One that is taken back
 *   and given again does not notify again.
 * - Presentation: tag `messageNotificationTag(chatId, messageId)`, group
 *   `chatNotificationGroup(chatId)` (the Mac identifiers), title and body from
 *   `notificationContent`.
 * - Click: the platform focuses the window; this opens the chat at the message.
 * - Buttons, where the browser has them (`buttons.ts`): a bot's own, and Reply.
 * - Read: when the chat's read frontier reaches a shown message, its
 *   notification closes (Mac `NotificationSyncOps`: `messageId <= readUpTo`).
 *   A reaction is to a message read long ago: its notification closes when the
 *   chat is read further, or when the server counts no unseen reactions.
 *   An entry leaving the feed does not close anything.
 * - Deleted: its notification closes, told by the chat's last message going
 *   back behind it. The message's own row says nothing: it also leaves the
 *   device when the feed releases it.
 * - Page gone: a reload or a closed tab closes them all, for the next page
 *   knows nothing of them and could neither close nor open them.
 * - Edit: the Mac schedules only for new messages and never touches a shown
 *   notification on edit; an edit changes a row, not the feed, so nothing here.
 */

import {
  rowKey,
  rowKeyOf,
  receivedMessageRowId,
  type ChatRow,
  type DialogRow,
  type MessageRow,
  type NewReaction,
  type RowKey,
  type SpaceRow,
  type UserRow,
} from "@inline/core-protocol"
import type { ChatID, MessageID, UserID } from "@inline/ids"
import {
  chatNotificationGroup,
  decideMessageNotification,
  messageNotificationTag,
  resolveNotificationMode,
  type Capability,
  type ChatNotificationMode,
  type Clock,
  type GlobalNotificationMode,
  type NotificationData,
  type NotificationDecision,
  type Notifications,
} from "@inline/platform"
import { computed, effect, signal, untracked, type Dispose, type ReadSignal } from "@inline/reactive"
import { encodeDestination, type Destination, type PaneState, type Workspace } from "@inline/view"
import { chatTitle, compareMessageIds, inheritedNotificationMode, messageNotificationFacts, type AccountSession } from "@inline/view/features"
import { isCallTranscript, isNudge, isUrgentNudge, noticeBody, notificationContent, reactionContent } from "./content"
import { NotificationButtons } from "./buttons"
import { createViewingTracker, type ViewingChannel, type ViewingTracker } from "./viewing"

/** Link roles (`LinkRole` from `@inline/link`; `AppRuntime.role` in `web/src/app`). */
export type CoreRole = "connecting" | "leader" | "follower" | "handoff" | "superseded" | "closed"

/**
 * What the controller reads from the session. `AccountSession` fits.
 * `dialogFor` is the session's chat-to-dialog lookup (`ChatRow.dialogId`),
 * the same as `dialogRowOf` below.
 */
export type NotificationSession = Pick<AccountSession, "userId" | "client" | "chats" | "dialogFor" | "intents" | "openChat" | "actions" | "drafts"> & {
  readonly workspace: Pick<Workspace, "open"> & {
    readonly panes: ReadSignal<readonly PaneState[]>
    readonly focusedPane: ReadSignal<PaneState>
    readonly focusedDestination: ReadSignal<Destination>
  }
}

/**
 * Overrides for the notification settings. The chat's mode comes from its
 * dialog row (`notificationMode`, absent: follow the parent chat, then the account). Without the
 * others the Mac defaults apply (mode `all`, reactions and sound on).
 */
export type NotificationSettings = {
  readonly globalMode?: () => GlobalNotificationMode
  /** Whether a reaction to one of the user's messages notifies. */
  readonly reactions?: () => boolean
  /** Overrides the dialog's `notificationMode`. */
  readonly chatMode?: (chatId: ChatID) => ChatNotificationMode
  readonly soundEnabled?: () => boolean
}

/** What a sound player (Phase 3) gets for each notification shown with sound. */
export type NotificationSoundEvent = {
  readonly chatId: ChatID
  readonly messageId: MessageID
  readonly urgent: boolean
}

export type NotificationControllerOptions = {
  readonly session: NotificationSession
  readonly notifications: Capability<Notifications>
  /** The person's switch (`NotificationSwitch.chosen`). */
  readonly enabled: ReadSignal<boolean>
  readonly lifecycle: { readonly visible: ReadSignal<boolean>; readonly focused: ReadSignal<boolean>; onPageHide?(listener: () => void): Dispose }
  /** Whether a picture is on the device, so that it can be shown without a download. Default: none is. */
  readonly pictureReady?: (url: string) => boolean
  /**
   * This context's link role. Only `leader` shows; `undefined` (a connector
   * without an election, such as an in-process core) counts as the only
   * context. Omitted: this context is the only one.
   */
  readonly role?: ReadSignal<CoreRole | undefined>
  /** Wall clock, milliseconds since the epoch (`systemClock()` from `@inline/platform`). */
  readonly clock: Clock
  /** Shares which chats each context is viewing (a `BroadcastChannel` per account). */
  readonly channel?: ViewingChannel
  readonly contextId?: string
  /** Whether the window has room for the focused pane only (a phone). Default: it shows them all. */
  readonly onePane?: ReadSignal<boolean>
  readonly settings?: NotificationSettings
  /** Hook for notification sounds (Phase 3). Called after a notification with sound is shown. */
  readonly onSound?: (event: NotificationSoundEvent) => void
}

export type NotificationController = {
  /** Tags this controller showed that are still open as far as it knows. */
  openTags(): string[]
  /** The decision for one message, as the controller would make it now. For diagnostics. */
  decide(message: MessageRow): NotificationDecision
  readonly viewing: ViewingTracker
  dispose: Dispose
}

/**
 * What a message notification carries; plain strings so it can cross the preload bridge. One of a push
 * (`src/sw/push.ts`) may name no message, or no chat.
 */
export type MessageNotificationData = {
  readonly kind: "message"
  readonly chatId?: string
  readonly messageId?: string
  /** The recipient, as the Mac's `recipientUserId`: a click never acts for another account. */
  readonly userId: string
  /** A typed reply that no window was left to send (`src/sw/notification-clicks.ts`). */
  readonly unsent?: string
}

const isMessageData = (data: NotificationData): data is MessageNotificationData =>
  data.kind === "message" &&
  (data.chatId === undefined || typeof data.chatId === "string") &&
  (data.messageId === undefined || typeof data.messageId === "string") &&
  typeof data.userId === "string"

/** How long a reply may wait for the message it answers. A later notification would come out of nowhere. */
export const AUTHOR_WAIT_MS = 5_000

/** Tags remembered as handled; far above the feed's 50 entries. */
const CONSIDERED_LIMIT = 1000

const higher = (a: MessageID | undefined, b: MessageID | undefined): MessageID | undefined => {
  if (a === undefined) return b
  if (b === undefined) return a
  return compareMessageIds(a, b) >= 0 ? a : b
}

const randomContextId = () => Math.random().toString(36).slice(2, 12)

type OpenNotification = {
  readonly chatId: ChatID
  readonly messageId: MessageID
  /** The chat's last message has come this far. */
  reached?: boolean
  /** For a reaction: how far the chat was read when it came, and whether the server has counted it as unseen. */
  readonly reaction?: { readonly readMax: MessageID | undefined; counted?: boolean }
}

/** The Mac's identifier for a reaction's notification. */
const reactionNotificationTag = ({ chatId, messageId, userId, emoji }: NewReaction) => `chat_${chatId}_reaction_${messageId}_${userId}_${emoji}`

/** A message whose decision waits for the rows of the messages it answers. */
type WaitingReply = { readonly key: RowKey; readonly missing: readonly string[] }

export const createNotificationController = (options: NotificationControllerOptions): NotificationController => {
  const { session, clock, settings } = options
  const store = session.client.store
  const me: UserID = session.userId
  const considered = new Set<string>()
  const open = new Map<string, OpenNotification>()
  const openChats = signal<readonly ChatID[]>([])
  const disposers: Dispose[] = []
  let disposed = false

  const feed = session.client.subscribe({ kind: "newMessages" })
  disposers.push(() => feed.unsubscribe())

  const viewing = createViewingTracker({
    panes: computed(() => {
      const { focusedDestination, focusedPane, panes } = session.workspace
      // Settings covers them all.
      if (focusedDestination.get().kind === "settings") return []
      return options.onePane?.get() ? [focusedPane.get()] : panes.get()
    }),
    visible: options.lifecycle.visible,
    focused: options.lifecycle.focused,
    contextId: options.contextId ?? randomContextId(),
    ...(options.channel ? { channel: options.channel } : {}),
  })

  const isLeader = () => {
    if (!options.role) return true
    const role = options.role.peek()
    return role === undefined || role === "leader"
  }

  const peek = <R>(kind: "user" | "chat" | "space" | "message", id: string) =>
    store.peekRow(rowKey(kind, id)) as R | undefined

  /**
   * The chat's dialog row: `rowKey("dialog", chat.dialogId)` from the chat
   * row (the feed and the sidebar ship it with each dialog). A chat row
   * without `dialogId` has none (`session.dialogFor` reads the same field).
   * Tracked when called tracked.
   */
  const dialogRowOf = (chatId: ChatID): DialogRow | undefined => {
    const dialogId = store.row("chat", chatId).get()?.dialogId
    if (dialogId === undefined) return session.dialogFor(chatId).get()
    return store.rowByKey(rowKey("dialog", dialogId)).get() as DialogRow | undefined
  }

  const dialogOf = (chatId: ChatID): DialogRow | undefined => untracked(() => dialogRowOf(chatId))

  const chatModeOf = (chatId: ChatID): ChatNotificationMode =>
    settings?.chatMode?.(chatId) ?? inheritedNotificationMode(chatId, (id) => peek<ChatRow>("chat", id), dialogOf)

  /** The highest read frontier known for a chat. Tracked when called tracked. */
  const readMaxOf = (chatId: ChatID): MessageID | undefined => {
    const fromDialog = dialogRowOf(chatId)?.readMaxId
    const fromModel = session.chats.resident.get().includes(chatId)
      ? session.chats.peek(chatId)?.readState.get()?.readMaxId
      : undefined
    return higher(fromDialog, fromModel)
  }

  const publishOpenChats = () => {
    const chats: ChatID[] = []
    for (const entry of open.values()) if (!chats.includes(entry.chatId)) chats.push(entry.chatId)
    openChats.set(chats)
  }

  const forget = (tag: string) => {
    if (open.delete(tag)) publishOpenChats()
  }

  /** What a message answers: the one it replies to, and the one its reply thread is anchored on. */
  const answeredBy = (message: MessageRow): string[] => {
    const chat = peek<ChatRow>("chat", message.chatId)
    return [
      ...(message.replyToMessageId ? [receivedMessageRowId(message.chatId, message.replyToMessageId)] : []),
      ...(chat?.parentChatId && chat.parentMessageId ? [receivedMessageRowId(chat.parentChatId, chat.parentMessageId)] : []),
    ]
  }

  const authorOf = (id: string): UserID | undefined => peek<MessageRow>("message", id)?.fromId

  /** `answersMe`: decide as if the message answers one of the user's. */
  const decide = (message: MessageRow, answersMe = false): NotificationDecision => {
    const chatId = message.chatId
    const chat = peek<ChatRow>("chat", chatId)
    const dialog = dialogOf(chatId)
    const readMax = untracked(() => readMaxOf(chatId))
    // A reply to me, or a message in a reply thread anchored on my message.
    const authors = answeredBy(message).map(authorOf)
    const repliedToAuthor = answersMe || authors.includes(me) ? me : authors.find((author) => author !== undefined)
    // `messageNotificationFacts` does not read `mentioned`, `silent` or the
    // dialog's mode yet; they are applied around it here.
    const facts = messageNotificationFacts({
      message,
      me,
      newlyInserted: true,
      chat,
      dialog,
      viewingConversation: viewing.isViewing(chatId),
      nowMs: clock.now(),
      chatMode: chatModeOf(chatId),
      ...(settings?.globalMode ? { globalMode: settings.globalMode() } : {}),
      ...(settings?.soundEnabled ? { soundEnabled: settings.soundEnabled() } : {}),
      ...(repliedToAuthor !== undefined ? { repliedToAuthor } : {}),
    })
    return decideMessageNotification({
      ...facts,
      mentionsMe: facts.mentionsMe || message.mentioned === true,
      silentSend: message.silent === true,
      // Unread when it arrived (the core checked); still unread now?
      unread: message.messageId === undefined || readMax === undefined || compareMessageIds(message.messageId, readMax) > 0,
      // TODO(contract): `countsAsUnread` is not on `MessageRow`; it defaults to counting.
      nudge: isNudge(message),
      urgentNudge: isUrgentNudge(message),
      callTranscript: isCallTranscript(message),
    })
  }

  const remember = (tag: string) => {
    considered.add(tag)
    if (considered.size > CONSIDERED_LIMIT) {
      const oldest = considered.values().next().value
      if (oldest !== undefined) considered.delete(oldest)
    }
  }

  const consider = (message: MessageRow) => {
    const messageId = message.messageId
    if (messageId === undefined) return
    const tag = messageNotificationTag(message.chatId, messageId)
    if (considered.has(tag)) return
    remember(tag)
    if (!options.notifications.available || !isLeader()) return
    const decision = decide(message)
    if (decision.notify) return show(message, messageId, decision)
    const missing = answeredBy(message).filter((id) => authorOf(id) === undefined)
    if (missing.length === 0 || !decide(message, true).notify) return
    const entry: WaitingReply = { key: rowKeyOf(message), missing }
    waiting.set([...waiting.peek(), entry])
    clock.setTimeout(() => stopWaiting(entry), AUTHOR_WAIT_MS)
  }

  const waiting = signal<readonly WaitingReply[]>([])
  const stopWaiting = (entry: WaitingReply) => waiting.set(waiting.peek().filter((other) => other !== entry))
  disposers.push(
    effect(() => {
      for (const entry of waiting.get()) {
        const arrived = entry.missing.filter((id) => store.row("message", id).get() !== undefined)
        if (arrived.length === 0) continue
        untracked(() => {
          const message = store.peekRow(entry.key)
          const decision = message?.kind === "message" && isLeader() ? decide(message) : undefined
          if (decision?.notify !== true && message && arrived.length < entry.missing.length) return
          stopWaiting(entry)
          if (message?.kind === "message" && message.messageId !== undefined && decision?.notify) show(message, message.messageId, decision)
        })
      }
    }),
    () => waiting.set([]),
  )

  const urlOf = (chatId: ChatID, messageId: MessageID) => encodeDestination({ kind: "message", chatId, messageId })
  /** Tags of notices about pressed buttons: nothing closes them but the user and the page's end. */
  const notices = new Set<string>()
  const buttons = new NotificationButtons({
    session,
    clock,
    notice(chatId, messageId, title, body) {
      // Signed out while the press was on its way: nothing of this account may come up.
      if (disposed || !options.notifications.available) return
      const tag = `${messageNotificationTag(chatId, messageId)}.notice`
      const data: MessageNotificationData = { kind: "message", chatId, messageId, userId: me }
      notices.add(tag)
      options.notifications.show({ tag, title, body: noticeBody(body), silent: true, url: urlOf(chatId, messageId), data })
    },
  })

  /** Show a notification about `message`: that it came, or (`reaction`) that somebody reacted to it. */
  const show = (
    message: MessageRow,
    messageId: MessageID,
    decision: { readonly silent: boolean; readonly urgent: boolean },
    reaction?: NewReaction,
    ownerAsked = false,
  ) => {
    const notifications = options.notifications
    if (!notifications.available || !options.enabled.peek()) return
    const chatId = message.chatId
    const tag = reaction ? reactionNotificationTag(reaction) : messageNotificationTag(chatId, messageId)
    const chat = peek<ChatRow>("chat", chatId)
    const dialog = dialogOf(chatId)
    const sender = peek<UserRow>("user", reaction?.userId ?? message.fromId)
    const hasButtons = !reaction && notifications.buttons() > 0
    if (hasButtons && !ownerAsked && buttons.mustAsk(message, sender)) {
      const key = rowKeyOf(message)
      void buttons.ask(message.fromId).then(() => {
        const now = disposed || !isLeader() ? undefined : store.peekRow(key)
        const again = now?.kind === "message" ? decide(now) : undefined
        if (now?.kind === "message" && again?.notify) show(now, messageId, again, undefined, true)
      })
      return
    }
    const about = {
      message,
      sender,
      chat,
      space: chat?.spaceId ? peek<SpaceRow>("space", chat.spaceId) : undefined,
      isDirect: (dialog?.peerUserId ?? chat?.peerUserId) !== undefined,
      chatTitle: chatTitle(chat, undefined),
    }
    const content = reaction ? reactionContent({ ...about, emoji: reaction.emoji }) : notificationContent(about)
    const data: MessageNotificationData = { kind: "message", chatId, messageId, userId: me }
    const shown = notifications.show({
      tag,
      title: content.title,
      body: content.body,
      group: chatNotificationGroup(chatId),
      ...(sender?.photoUrl && options.pictureReady?.(sender.photoUrl) ? { icon: sender.photoUrl } : {}),
      silent: decision.silent,
      urgent: decision.urgent,
      ...(hasButtons ? { actions: buttons.of(message, sender) } : {}),
      url: urlOf(chatId, messageId),
      data,
    })
    if (!shown) return
    open.set(tag, { chatId, messageId, ...(reaction ? { reaction: { readMax: untracked(() => readMaxOf(chatId)) } } : {}) })
    publishOpenChats()
    if (!decision.silent) options.onSound?.({ chatId, messageId, urgent: decision.urgent })
  }

  const considerReaction = (reaction: NewReaction) => {
    const { chatId, messageId } = reaction
    const tag = reactionNotificationTag(reaction)
    if (considered.has(tag)) return
    const message = peek<MessageRow>("message", receivedMessageRowId(chatId, messageId))
    if (!message) return
    remember(tag)
    if (!options.notifications.available || !isLeader() || settings?.reactions?.() === false) return
    // Every mode but None, "only mentions" too, as on the Mac.
    if (resolveNotificationMode(chatModeOf(chatId), settings?.globalMode?.() ?? "all") === "none") return
    if (viewing.isViewing(chatId)) return
    show(message, messageId, { silent: settings?.soundEnabled?.() === false, urgent: false }, reaction)
  }

  const reactions = session.client.subscribe({ kind: "newReactions" })
  disposers.push(
    () => reactions.unsubscribe(),
    effect(() => {
      const resource = reactions.resource.get()
      if (resource?.kind === "newReactions") untracked(() => resource.reactions.forEach(considerReaction))
    }),
  )

  // The feed: each key once. A key whose row has not arrived yet is retried on the next change.
  let handled = new Set<RowKey>()
  disposers.push(
    effect(() => {
      const keys = feed.list.get()
      untracked(() => {
        const next = new Set<RowKey>()
        for (const key of keys) {
          if (handled.has(key)) {
            next.add(key)
            continue
          }
          const row = store.peekRow(key)
          if (row?.kind !== "message") continue
          next.add(key)
          consider(row)
        }
        handled = next
      })
    }),
  )

  // Close notifications the user has read (here or on another device), and those of deleted messages.
  disposers.push(
    effect(() => {
      for (const chatId of openChats.get()) {
        const readMax = readMaxOf(chatId)
        const chat = store.row("chat", chatId).get()
        const last = chat?.lastMessageId
        const unseenReactions = dialogRowOf(chatId)?.unreadReactionsCount
        untracked(() => {
          for (const [tag, entry] of Array.from(open)) {
            if (entry.chatId !== chatId) continue
            let read = readMax !== undefined && compareMessageIds(entry.messageId, readMax) <= 0
            if (entry.reaction) {
              if (unseenReactions) entry.reaction.counted = true
              read = (entry.reaction.counted === true && unseenReactions === 0) || (read && readMax !== entry.reaction.readMax)
            }
            const reached = last !== undefined && compareMessageIds(last, entry.messageId) >= 0
            if (reached) entry.reached = true
            // The chat ended with it or a later one, and no longer does.
            const deleted = chat !== undefined && !reached && entry.reached === true
            if (!read && !deleted) continue
            if (options.notifications.available) {
              // Seeing a reaction reads no message: an unread one of the chat stays on screen.
              if (read && !entry.reaction) options.notifications.close(tag)
              else options.notifications.withdraw(tag)
            }
            forget(tag)
          }
        })
      }
    }),
  )

  if (options.notifications.available) {
    disposers.push(
      options.notifications.onClick(({ tag, data, press }) => {
        if (!isMessageData(data) || data.userId !== me) return false
        const chatId = data.chatId as ChatID | undefined
        const messageId = data.messageId as MessageID | undefined
        forget(tag)
        // Which one is not said: the window comes to the front, at the chat where there is one.
        if (chatId === undefined || messageId === undefined) {
          if (chatId !== undefined) session.workspace.open({ kind: "chat", chatId })
          return true
        }
        if (press) buttons.press(press, chatId, messageId)
        else {
          if (data.unsent !== undefined) buttons.keepUnsent(data.unsent, chatId, messageId)
          session.workspace.open({ kind: "message", chatId, messageId })
        }
        return true
      }),
    )
  }

  const closeAll = () => {
    if (options.notifications.available) for (const tag of [...open.keys(), ...notices]) options.notifications.close(tag)
    open.clear()
    notices.clear()
    publishOpenChats()
  }
  disposers.push(
    effect(() => {
      const enabled = options.enabled.get()
      untracked(() => {
        // A reply that came while it was off does not notify once it is on.
        waiting.set([])
        if (!enabled) closeAll()
      })
    }),
  )
  if (options.lifecycle.onPageHide) disposers.push(options.lifecycle.onPageHide(closeAll))

  return {
    openTags: () => [...open.keys()],
    decide: (message) => decide(message),
    viewing,
    dispose() {
      if (disposed) return
      disposed = true
      for (const dispose of disposers.splice(0).reverse()) dispose()
      viewing.dispose()
      // Signing out: nothing of this account stays on screen.
      closeAll()
    },
  }
}
