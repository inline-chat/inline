import type { MessageActionResponseUi } from "@inline-chat/protocol/core"
import type { ActionAnswer } from "@inline/core-protocol"

/** What a bot answers to a button, a form, a stop or one of its settings. */
export const actionAnswer = (ui: MessageActionResponseUi | undefined): ActionAnswer | undefined => {
  const kind = ui?.kind
  switch (kind?.oneofKind) {
    case "toast":
      return { kind: "toast", text: kind.toast.text }
    case "alert":
      return { kind: "alert", text: kind.alert.text, ...(kind.alert.title ? { title: kind.alert.title } : {}) }
    case "openUrl": {
      const { url, hostLabel, unreachableText } = kind.openUrl
      return { kind: "url", url, ...(hostLabel ? { host: hostLabel } : {}), ...(unreachableText ? { unreachable: unreachableText } : {}) }
    }
    default:
      return undefined
  }
}
