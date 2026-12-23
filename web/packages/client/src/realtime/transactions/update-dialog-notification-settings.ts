import { Method, type RpcCall, type RpcResult } from "@inline-chat/protocol/core"
import type { DialogNotificationMode } from "../../database/models"
import { protocolDialogNotificationMode } from "../updates/dialog-state"
import { DialogFieldTransaction, type DialogFieldContext } from "./dialog-field"

export type UpdateDialogNotificationSettingsContext = DialogFieldContext<"notificationMode"> & {
  /** Absent: the chat follows the account's settings. */
  mode?: DialogNotificationMode
}

/** `UPDATE_DIALOG_NOTIFICATION_SETTINGS`. */
export class UpdateDialogNotificationSettingsTransaction extends DialogFieldTransaction<
  "notificationMode",
  UpdateDialogNotificationSettingsContext
> {
  readonly method = Method.UPDATE_DIALOG_NOTIFICATION_SETTINGS

  constructor(context: UpdateDialogNotificationSettingsContext) {
    super(context, "notificationMode", context.mode)
  }

  input({ peerId, mode }: UpdateDialogNotificationSettingsContext): RpcCall["input"] {
    const notificationSettings = protocolDialogNotificationMode(mode)
    return {
      oneofKind: "updateDialogNotificationSettings",
      updateDialogNotificationSettings: { peerId, ...(notificationSettings ? { notificationSettings } : {}) },
    }
  }

  protected answer(result: RpcResult["result"]) {
    return result.oneofKind === "updateDialogNotificationSettings"
      ? result.updateDialogNotificationSettings.updates
      : undefined
  }
}

export const updateDialogNotificationSettings = (context: UpdateDialogNotificationSettingsContext) =>
  new UpdateDialogNotificationSettingsTransaction(context)
