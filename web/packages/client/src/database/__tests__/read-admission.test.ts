import { chatId, messageId } from "@inline/ids"
import { describe, expect, it } from "vitest"
import { DbObjectKind, messageKey, type DbModel } from "../models"
import { DbReadAdmission } from "../read-admission"

const chat = chatId(10)
const message = (id: number, date: number): DbModel =>
  ({ kind: DbObjectKind.Message, id: messageKey(chat, messageId(id)), chatId: chat, messageId: messageId(id), date }) as DbModel

describe("DbReadAdmission: clear-before", () => {
  it("drops stored server messages of the chat dated before the cutoff, from disk and from pending writes", () => {
    const admission = new DbReadAdmission()
    const pendingOld = message(5, 100)
    admission.stamp({ type: "write", kind: DbObjectKind.Message, id: pendingOld.id, value: pendingOld })
    admission.stamp({ type: "clear-before", chatId: chat, beforeDate: 200 })
    expect(admission.reconcile(DbObjectKind.Message, message(5, 100))).toBeUndefined()
    expect(admission.reconcile(DbObjectKind.Message, message(6, 150))).toBeUndefined()
    expect(admission.reconcile(DbObjectKind.Message, message(7, 250))).toBeDefined()
    // Another chat, an undated row and a local send are not touched.
    const other = { ...message(6, 150), chatId: chatId(11), id: messageKey(chatId(11), messageId(6)) } as DbModel
    expect(admission.reconcile(DbObjectKind.Message, other)).toBeDefined()
    expect(admission.reconcile(DbObjectKind.Message, message(8, 0))).toBeDefined()
    const local = { ...message(9, 150), messageId: messageId(-9), id: messageKey(chat, messageId(-9)) } as DbModel
    expect(admission.reconcile(DbObjectKind.Message, local)).toBeDefined()
  })
})
