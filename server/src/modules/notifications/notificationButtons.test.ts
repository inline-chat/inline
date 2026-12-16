import { describe, expect, it } from "bun:test"
import {
  AgentGrantRequirement,
  MessageAction_Style,
  type MessageAction,
  type MessageActions,
} from "@inline-chat/protocol/core"
import type { DbUser } from "@in/server/db/schema"
import {
  maxNotificationButtons,
  notificationButtonCandidates,
  notificationButtonsForRecipient,
} from "./notificationButtons"

const callback = (actionId: string, text: string, extra: Partial<MessageAction> = {}): MessageAction => ({
  actionId,
  text,
  style: MessageAction_Style.DEFAULT,
  requiredGrant: AgentGrantRequirement.NONE,
  action: { oneofKind: "callback", callback: { data: new Uint8Array() } },
  ...extra,
})

const actions = (...rows: MessageAction[][]): MessageActions => ({ rows: rows.map((row) => ({ actions: row })) })

describe("notification button candidates", () => {
  it("keeps callbacks in order with their styles and grants", () => {
    const candidates = notificationButtonCandidates(actions(
      [callback("deny", "Deny", { style: MessageAction_Style.DESTRUCTIVE }),
        callback("allow", " Allow ", { style: MessageAction_Style.PRIMARY, requiredGrant: AgentGrantRequirement.APPROVE })],
    ))
    expect(candidates).toEqual([
      { button: { id: "deny", title: "Deny", style: "destructive" }, requiredGrant: AgentGrantRequirement.NONE },
      { button: { id: "allow", title: "Allow", style: "primary" }, requiredGrant: AgentGrantRequirement.APPROVE },
    ])
  })

  it("leaves out buttons that need the chat: confirm steps, links, copy and compose", () => {
    const candidates = notificationButtonCandidates(actions([
      callback("confirm", "Delete", { confirm: { title: "Sure?" } }),
      { ...callback("link", "Open"), action: { oneofKind: "openUrl", openUrl: { url: "https://inline.chat" } } },
      { ...callback("copy", "Copy"), action: { oneofKind: "copyText", copyText: { text: "x" } } },
      callback("", "No id"),
      callback("blank", "  "),
      callback("ok", "OK"),
      callback("ok", "Duplicate"),
    ]))
    expect(candidates.map((candidate) => candidate.button.id)).toEqual(["ok"])
  })

  it("caps the count after the grant check, across rows", async () => {
    const all = actions([callback("a", "A"), callback("b", "B")], [callback("c", "C"), callback("d", "D")])
    expect(notificationButtonCandidates(all).map((candidate) => candidate.button.id)).toEqual(["a", "b", "c", "d"])
    const bot = { id: 5, bot: true } as DbUser
    const buttons = await notificationButtonsForRecipient({ actions: all, sender: bot, recipientUserId: 9 })
    expect(buttons.map((button) => button.id)).toEqual(["a", "b", "c"])
    expect(buttons).toHaveLength(maxNotificationButtons)
  })

  it("never offers buttons on messages from people", async () => {
    const person = { id: 5, bot: false } as DbUser
    expect(await notificationButtonsForRecipient({ actions: actions([callback("a", "A")]), sender: person, recipientUserId: 9 }))
      .toEqual([])
  })

  it("has nothing for messages without actions", () => {
    expect(notificationButtonCandidates(undefined)).toEqual([])
    expect(notificationButtonCandidates({ rows: [] })).toEqual([])
  })
})
