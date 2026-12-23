import { Method, type RpcCall, type RpcResult } from "@inline-chat/protocol/core"
import { DialogFieldTransaction, type DialogFieldContext } from "./dialog-field"

export type UpdateDialogArchivedContext = DialogFieldContext<"archived"> & {
  archived: boolean
}

/** `UPDATE_DIALOG_ARCHIVED`. */
export class UpdateDialogArchivedTransaction extends DialogFieldTransaction<"archived", UpdateDialogArchivedContext> {
  readonly method = Method.UPDATE_DIALOG_ARCHIVED

  constructor(context: UpdateDialogArchivedContext) {
    super(context, "archived", context.archived)
  }

  input({ peerId, archived }: UpdateDialogArchivedContext): RpcCall["input"] {
    return { oneofKind: "updateDialogArchived", updateDialogArchived: { peerId, archived } }
  }

  protected answer(result: RpcResult["result"]) {
    return result.oneofKind === "updateDialogArchived" ? result.updateDialogArchived.updates : undefined
  }
}

export const updateDialogArchived = (context: UpdateDialogArchivedContext) =>
  new UpdateDialogArchivedTransaction(context)
