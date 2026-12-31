/**
 * The sidebar's folders: made, renamed, moved and taken away while connected.
 * The server answers with the folder and every chat it put somewhere else.
 */
import { DeleteDialogFolderDisposition, Method, type Dialog, type DialogFolder, type UpdateDialogFolderInput } from "@inline-chat/protocol/core"
import type { Intent } from "@inline/core-protocol"
import { inlineId, protocolId } from "@inline/ids"
import type { Db } from "../database"
import { DbObjectKind } from "../database/models"
import type { RealtimeClient } from "../realtime/realtime"
import { upsertDialog } from "../realtime/transactions/mappers"
import { putDialogFolder } from "../realtime/updates/dialog-state"
import { folderPlace } from "./dialog-place"
import { inputPeerForChat } from "./peers"
import { RpcActionTransaction } from "./rpc-action"

export type FolderIntent = Extract<Intent, { kind: "createFolder" | "updateFolder" | "moveFolder" | "deleteFolder" }>

const put = (db: Db, folder: DialogFolder | undefined, dialogs: readonly Dialog[], asked: number | undefined) => {
  if (folder) putDialogFolder(db, folder)
  for (const dialog of dialogs) upsertDialog(db, dialog, undefined, { asked })
}

const update = (folderId: bigint, change: Partial<UpdateDialogFolderInput>) =>
  new RpcActionTransaction(
    Method.UPDATE_DIALOG_FOLDER,
    {
      oneofKind: "updateDialogFolder",
      updateDialogFolder: {
        folderId,
        titleUpdate: { oneofKind: undefined },
        emojiUpdate: { oneofKind: undefined },
        pinnedOrderUpdate: { oneofKind: undefined },
        ...change,
      },
    },
    (result, db, asked) => {
      if (result?.oneofKind === "updateDialogFolder") put(db, result.updateDialogFolder.folder, result.updateDialogFolder.dialogs, asked)
    },
  )

const emojiUpdate = (emoji: string | null): UpdateDialogFolderInput["emojiUpdate"] =>
  emoji === null ? { oneofKind: "clearEmoji", clearEmoji: true } : { oneofKind: "emoji", emoji }

/** False when a folder cannot go where it was put. */
export const runFolderAction = async ({ db, realtime }: { readonly db: Db; readonly realtime: RealtimeClient }, intent: FolderIntent): Promise<boolean> => {
  switch (intent.kind) {
    case "createFolder": {
      const { chatIds, title, emoji, place } = intent
      let made: bigint | undefined
      await realtime.execute(
        new RpcActionTransaction(
          Method.CREATE_DIALOG_FOLDER,
          {
            oneofKind: "createDialogFolder",
            createDialogFolder: { peers: chatIds.map((chatId) => inputPeerForChat(db, chatId)), ...(title?.trim() ? { title: title.trim() } : {}), ...place },
          },
          (result, writer, asked) => {
            if (result?.oneofKind !== "createDialogFolder") return
            made = result.createDialogFolder.folder?.id
            put(writer, result.createDialogFolder.folder, result.createDialogFolder.dialogs, asked)
          },
        ),
      )
      if (emoji && made !== undefined) await realtime.execute(update(made, { emojiUpdate: emojiUpdate(emoji) }))
      return true
    }
    case "updateFolder": {
      const { title, emoji } = intent
      await realtime.execute(
        update(protocolId(inlineId(intent.folderId)), {
          ...(title === undefined ? {} : { titleUpdate: title.trim() ? { oneofKind: "title", title: title.trim() } : { oneofKind: "clearTitle", clearTitle: true } }),
          ...(emoji === undefined ? {} : { emojiUpdate: emojiUpdate(emoji) }),
        }),
      )
      return true
    }
    case "moveFolder": {
      const place = folderPlace(db, intent)
      if (!place) return false
      const { order, pinnedOrder } = place
      await realtime.execute(
        update(protocolId(inlineId(intent.folderId)), {
          ...(order === undefined ? {} : { order }),
          ...(pinnedOrder === undefined
            ? {}
            : { pinnedOrderUpdate: pinnedOrder === null ? { oneofKind: "clearPinnedOrder", clearPinnedOrder: true } : { oneofKind: "pinnedOrder", pinnedOrder } }),
        }),
      )
      return true
    }
    case "deleteFolder": {
      const id = inlineId(intent.folderId)
      await realtime.execute(
        new RpcActionTransaction(
          Method.DELETE_DIALOG_FOLDER,
          {
            oneofKind: "deleteDialogFolder",
            deleteDialogFolder: {
              folderId: protocolId(id),
              disposition: intent.closeChats ? DeleteDialogFolderDisposition.CLOSE_DIALOGS : DeleteDialogFolderDisposition.KEEP_DIALOGS,
            },
          },
          (result, writer, asked) => {
            if (result?.oneofKind !== "deleteDialogFolder") return
            put(writer, undefined, result.deleteDialogFolder.dialogs, asked)
            const ref = writer.ref(DbObjectKind.DialogFolder, id)
            if (writer.get(ref)) writer.delete(ref)
          },
        ),
      )
      return true
    }
  }
}
