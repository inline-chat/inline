import { preparedShape } from "@in/server/db/preparedQueries"
import { db } from "@in/server/db"
import { UsersModel } from "@in/server/db/models/users"
import type { Transaction } from "@in/server/db/types"
import { chats, dialogFolders, dialogs, users, type DbChat, type DbDialog, type DbNewDialog } from "@in/server/db/schema"
import { and, asc, desc, eq, isNotNull, isNull, or, sql } from "drizzle-orm"
import type { PgInsertValue } from "drizzle-orm/pg-core"
import { currentChatSpaceId } from "@in/server/modules/dialogSpace"
import { FractionalIndex } from "@in/server/modules/fractionalIndex"

export type DialogOpenPlacement = "top" | "bottom"

// Product default. Keep aligned with DialogOpenPlacement.defaultValue in InlineKit.
export const defaultDialogOpenPlacement: DialogOpenPlacement = "top"

type ChatForDialogOpen = Pick<
  DbChat,
  "id" | "spaceId" | "type" | "minUserId" | "maxUserId" | "parentChatId" | "parentMessageId"
>
type DialogForOpenDefault = Pick<DbDialog, "open">
type DialogForOpenFields = Pick<DbDialog, "open" | "order">
type SetDialogOpenForUsersInput = {
  chat: ChatForDialogOpen
  userIds: number[]
  open: boolean
  order?: string | null
  folderId?: number
  openPlacementByUserId?: ReadonlyMap<number, DialogOpenPlacement>
  showInChatList?: boolean
  /**
   * For sends, whose chat is nearly always open already. Seeing that takes no lock, so a send doesn't
   * wait on its recipients' other work. It can miss a close that commits at the same moment, so a
   * person's own open doesn't use it.
   */
  leaveOpenChatsAlone?: boolean
}

// Sidebar inbox state is tri-state by design:
// - true: explicitly shown in the sidebar inbox
// - false: explicitly removed from the sidebar inbox
// - null: no user choice yet; currently treated as closed
//
// New-row product defaults are still materialized here at insert time. That
// lets new DM rows start open while old/null rows remain closed until a write
// explicitly opens them.

export function defaultDialogOpenForChat(chat: Pick<DbChat, "type">): boolean {
  return chat.type === "private"
}

/** Use this when making visibility decisions from stored dialog state. */
export function effectiveDialogOpenForDialog(dialog: DialogForOpenDefault): boolean {
  return dialog.open === true
}

/** Preserve tri-state over the wire: null means no authoritative open/close choice. */
export function encodedDialogOpen(dialog: DialogForOpenDefault): boolean | undefined {
  return dialog.open ?? undefined
}

/** Use this for new dialog rows so every write path follows the same defaulting rule. */
export function dialogOpenDefaultsForChat(
  chat: Pick<DbChat, "type">,
): Pick<DbNewDialog, "open"> & Partial<Pick<DbNewDialog, "order">> {
  if (defaultDialogOpenForChat(chat)) {
    return { open: true }
  }

  return { open: null }
}

/** Use this when a user action or incoming message explicitly opens an existing dialog. */
export function dialogOpenFieldsForOpen(
  dialog?: DialogForOpenFields,
  order?: string | null,
): Pick<DbNewDialog, "open"> & Partial<Pick<DbNewDialog, "order">> {
  if (dialog?.open === true && dialog.order) {
    return { open: true }
  }

  return {
    open: true,
    order: order ?? dialog?.order ?? dialogOrderAtPlacement(null, defaultDialogOpenPlacement),
  }
}

export async function nextDialogOrder(
  tx: Transaction,
  userId: number,
  lane: "sidebar" | "pinned" = "sidebar",
): Promise<string> {
  return dialogOrderForPlacement(tx, userId, "bottom", lane)
}

export async function dialogOrderForPlacement(
  tx: Transaction,
  userId: number,
  placement: DialogOpenPlacement,
  lane: "sidebar" | "pinned" = "sidebar",
): Promise<string> {
  // The user row is the database-owned serialization point for all derived
  // order allocations. Lock it before reading the edge so UPDATE_DIALOG_OPEN,
  // UPDATE_DIALOG_ORDER, and other dialog-opening paths cannot derive the same
  // fractional key on separate connections. No user key changes here: allow
  // message INSERTs to hold FK KEY SHARE while they own the chat row. FOR UPDATE
  // would deadlock with a dialog INSERT waiting for that same chat's FK lock.
  await tx.select({ id: users.id }).from(users).where(eq(users.id, userId)).for("no key update").limit(1)

  const column = lane === "pinned" ? dialogs.pinnedOrder : dialogs.order
  const laneFilter =
    lane === "pinned"
      ? eq(dialogs.pinned, true)
      : and(
          eq(dialogs.open, true),
          or(isNull(dialogs.pinned), eq(dialogs.pinned, false)),
          isNull(dialogs.folderId),
        )
  const [edgeDialog] = await tx
    .select({ order: column })
    .from(dialogs)
    .where(and(eq(dialogs.userId, userId), isNotNull(column), laneFilter))
    .orderBy(placement === "top" ? asc(column) : desc(column))
    .limit(1)

  let edgeOrder = edgeDialog?.order
  const folderColumn = lane === "pinned" ? dialogFolders.pinnedOrder : dialogFolders.order
  const folderLaneFilter = lane === "pinned"
    ? isNotNull(dialogFolders.pinnedOrder)
    : isNull(dialogFolders.pinnedOrder)
  const [edgeFolder] = await tx
    .select({ order: folderColumn })
    .from(dialogFolders)
    .where(and(eq(dialogFolders.userId, userId), folderLaneFilter))
    .orderBy(placement === "top" ? asc(folderColumn) : desc(folderColumn))
    .limit(1)
  if (
    edgeFolder?.order != null &&
    (edgeOrder == null || (placement === "top" ? edgeFolder.order < edgeOrder : edgeFolder.order > edgeOrder))
  ) {
    edgeOrder = edgeFolder.order
  }

  return dialogOrderAtPlacement(edgeOrder, placement)
}

export function dialogOrderAtPlacement(
  edgeOrder: string | null | undefined,
  placement: DialogOpenPlacement,
): string {
  return placement === "top" ? FractionalIndex.before(edgeOrder) : FractionalIndex.after(edgeOrder)
}

/**
 * Transactional primary-chat projection for membership mutations that already
 * own and have validated the target user row. Keeping the dialog in the same
 * transaction prevents a post-commit opener from racing membership removal.
 */
export async function openPrimarySpaceChatForUserInTransaction(
  tx: Transaction,
  input: {
    spaceId: number
    userId: number
    canAccessPublicChats: boolean
  },
): Promise<{ chat: DbChat; dialog: DbDialog; changed: boolean } | null> {
  if (!input.canAccessPublicChats) {
    return null
  }

  const [chat] = await tx
    .select()
    .from(chats)
    .where(
      and(
        eq(chats.spaceId, input.spaceId),
        eq(chats.type, "thread"),
        eq(chats.publicThread, true),
        eq(chats.threadNumber, 1),
        isNull(chats.parentChatId),
      ),
    )
    .limit(1)
  if (!chat) {
    return null
  }

  const { dialogs: userDialogs, changedDialogs } = await setDialogOpenForUsersInTransaction(tx, {
    chat,
    userIds: [input.userId],
    open: true,
    showInChatList: true,
  })
  const dialog = userDialogs.find((candidate) => candidate.userId === input.userId)
  if (!dialog) {
    return null
  }

  return {
    chat,
    dialog,
    changed: changedDialogs.some((candidate) => candidate.userId === input.userId),
  }
}

export async function setDialogOpenForUsers(
  input: SetDialogOpenForUsersInput,
): Promise<{ dialogs: DbDialog[]; changedDialogs: DbDialog[] }> {
  // Every derived allocation below takes the owning user's row lock. Keep
  // multi-user batches in one order so overlapping batches cannot deadlock.
  const userIds = (await UsersModel.getActiveUserIds(uniqueUserIds(input.userIds))).sort((a, b) => a - b)
  if (userIds.length === 0) {
    return { dialogs: [], changedDialogs: [] }
  }

  if (input.open && input.leaveOpenChatsAlone) {
    const existingDialogs = await dialogsForUsers(db, input.chat.id, userIds)
    if (existingDialogs.length === userIds.length && !existingDialogs.some((dialog) => needsOpening(dialog, input))) {
      return { dialogs: existingDialogs, changedDialogs: [] }
    }
  }

  return db.transaction((tx) => setDialogOpenForUsersInTransaction(tx, { ...input, userIds }))
}

/** The id list is one array parameter, so any number of users is the same prepared statement. */
function dialogsForUsers(executor: typeof db | Transaction, chatId: number, userIds: number[]): Promise<DbDialog[]> {
  return preparedShape("dialogs.byChatAndUsers", executor
    .select()
    .from(dialogs)
    .where(and(eq(dialogs.chatId, chatId), sql`${dialogs.userId} = any(${sql.param(userIds)}::bigint[])`)))
}

function needsOpening(dialog: DbDialog, input: Pick<SetDialogOpenForUsersInput, "folderId" | "showInChatList">): boolean {
  return (
    dialog.open !== true ||
    !dialog.order ||
    dialog.archived === true ||
    (input.folderId !== undefined && dialog.folderId !== input.folderId) ||
    (input.showInChatList !== false && dialog.chatListHidden === true)
  )
}

async function setDialogOpenForUsersInTransaction(
  tx: Transaction,
  input: SetDialogOpenForUsersInput,
): Promise<{ dialogs: DbDialog[]; changedDialogs: DbDialog[] }> {
  const userIds = uniqueUserIds(input.userIds).sort((a, b) => a - b)
  if (userIds.length === 0) {
    return { dialogs: [], changedDialogs: [] }
  }

    // Acquire all user owners before touching any dialog rows. Projection
    // writers use the same users -> dialogs order, so overlapping batches do
    // not deadlock or derive a stale fractional order. Bind each ID list as one
    // array so varying recipient counts do not consume new prepared SQL shapes.
    await preparedShape("users.lockOwners", tx.select({ id: users.id }).from(users)
      .where(sql`${users.id} = any(${sql.param(userIds)}::bigint[])`)
      .orderBy(asc(users.id))
      .for("no key update"))

    const existingDialogs = await dialogsForUsers(tx, input.chat.id, userIds)

    const existingUserIds = new Set(existingDialogs.map((dialog) => dialog.userId))
    const changedUserIds = new Set<number>()

    if (input.open) {
      const showInChatList = input.showInChatList !== false
      const dialogsToOpen = existingDialogs.filter((dialog) => needsOpening(dialog, input))
      const missingUserIds = userIds.filter((userId) => !existingUserIds.has(userId))
      if (dialogsToOpen.length === 0 && missingUserIds.length === 0) {
        return { dialogs: existingDialogs, changedDialogs: [] }
      }

      for (const dialog of dialogsToOpen) {
        const placement = input.openPlacementByUserId?.get(dialog.userId) ?? defaultDialogOpenPlacement
        const order =
          dialog.open === true && dialog.order
            ? undefined
            : await orderForUser(tx, dialog.userId, userIds.length, input.order, placement)

        await tx
          .update(dialogs)
          .set({
            ...dialogOpenFieldsForOpen(dialog, order),
            archived: false,
            ...(input.folderId !== undefined ? { folderId: input.folderId, pinned: false } : {}),
            ...(showInChatList ? { chatListHidden: null } : {}),
          })
          .where(and(eq(dialogs.chatId, input.chat.id), eq(dialogs.userId, dialog.userId)))
        changedUserIds.add(dialog.userId)
      }

      if (missingUserIds.length > 0) {
        const rows: PgInsertValue<typeof dialogs>[] = []

        for (const userId of missingUserIds) {
          const placement = input.openPlacementByUserId?.get(userId) ?? defaultDialogOpenPlacement
          rows.push({
            chatId: input.chat.id,
            userId,
            peerUserId: peerUserIdFor(input.chat, userId),
            spaceId: currentChatSpaceId(input.chat.id),
            ...dialogOpenFieldsForOpen(
              undefined,
              await orderForUser(tx, userId, userIds.length, input.order, placement),
            ),
            archived: false,
            ...(input.folderId !== undefined ? { folderId: input.folderId, pinned: false } : {}),
            ...chatListVisibilityFieldsForOpen(input.chat, showInChatList),
          })
        }

        await tx
          .insert(dialogs)
          .values(rows)
          .onConflictDoNothing()
        missingUserIds.forEach((userId) => changedUserIds.add(userId))
      }
    } else {
      const persistCloseUserIds = existingDialogs
        .filter(
          (dialog) =>
            dialog.open !== false || dialog.openedDate != null || dialog.order != null || dialog.folderId != null,
        )
        .map((dialog) => dialog.userId)
      const changedCloseUserIds = existingDialogs
        .filter((dialog) => effectiveDialogOpenForDialog(dialog) || dialog.folderId != null)
        .map((dialog) => dialog.userId)
      const missingUserIds = userIds.filter((userId) => !existingUserIds.has(userId))
      if (persistCloseUserIds.length === 0 && missingUserIds.length === 0) {
        return { dialogs: existingDialogs, changedDialogs: [] }
      }

      if (persistCloseUserIds.length > 0) {
        await tx
          .update(dialogs)
          .set({
            open: false,
            openedDate: null,
            order: null,
            folderId: null,
          })
          .where(and(eq(dialogs.chatId, input.chat.id), sql`${dialogs.userId} = any(${sql.param(persistCloseUserIds)}::bigint[])`))
        changedCloseUserIds.forEach((userId) => changedUserIds.add(userId))
      }

      if (missingUserIds.length > 0) {
        await tx
          .insert(dialogs)
          .values(
            missingUserIds.map((userId) => ({
              chatId: input.chat.id,
              userId,
              peerUserId: peerUserIdFor(input.chat, userId),
              spaceId: currentChatSpaceId(input.chat.id),
              open: false,
              openedDate: null,
              order: null,
            })),
          )
          .onConflictDoNothing()
      }
    }

    const finalDialogs = await tx
      .select()
      .from(dialogs)
      .where(and(eq(dialogs.chatId, input.chat.id), sql`${dialogs.userId} = any(${sql.param(userIds)}::bigint[])`))

    return {
      dialogs: finalDialogs,
      changedDialogs: finalDialogs.filter((dialog) => changedUserIds.has(dialog.userId)),
    }
}

async function orderForUser(
  tx: Transaction,
  userId: number,
  userCount: number,
  suppliedOrder?: string | null,
  placement: DialogOpenPlacement = defaultDialogOpenPlacement,
): Promise<string> {
  if (userCount === 1 && suppliedOrder != null) {
    return suppliedOrder
  }

  return dialogOrderForPlacement(tx, userId, placement)
}

function uniqueUserIds(userIds: number[]): number[] {
  return Array.from(new Set(userIds.filter((userId) => Number.isSafeInteger(userId) && userId > 0)))
}

function peerUserIdFor(chat: ChatForDialogOpen, userId: number): number | null {
  if (chat.type !== "private") {
    return null
  }

  if (chat.minUserId == null || chat.maxUserId == null) {
    return null
  }

  return chat.minUserId === userId ? chat.maxUserId : chat.minUserId
}

function chatListVisibilityFieldsForOpen(
  chat: ChatForDialogOpen,
  showInChatList: boolean,
): Partial<Pick<DbNewDialog, "chatListHidden">> {
  if (showInChatList) {
    return { chatListHidden: null }
  }

  if (chat.parentChatId != null || chat.parentMessageId != null) {
    return { chatListHidden: true }
  }

  return {}
}
