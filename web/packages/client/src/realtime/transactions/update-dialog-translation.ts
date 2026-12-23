import { Method, type RpcCall, type RpcResult } from "@inline-chat/protocol/core"
import { DialogFieldTransaction, type DialogFieldContext } from "./dialog-field"

export type UpdateDialogTranslationContext = DialogFieldContext<"translationEnabled"> & {
  enabled: boolean
}

/** `UPDATE_DIALOG_TRANSLATION`. */
export class UpdateDialogTranslationTransaction extends DialogFieldTransaction<
  "translationEnabled",
  UpdateDialogTranslationContext
> {
  readonly method = Method.UPDATE_DIALOG_TRANSLATION

  constructor(context: UpdateDialogTranslationContext) {
    super(context, "translationEnabled", context.enabled)
  }

  input({ peerId, enabled }: UpdateDialogTranslationContext): RpcCall["input"] {
    return {
      oneofKind: "updateDialogTranslation",
      updateDialogTranslation: { peerId, enabled, importLegacyEnabled: false },
    }
  }

  protected answer(result: RpcResult["result"]) {
    return result.oneofKind === "updateDialogTranslation" ? result.updateDialogTranslation.updates : undefined
  }
}

export const updateDialogTranslation = (context: UpdateDialogTranslationContext) =>
  new UpdateDialogTranslationTransaction(context)
