// A person's view of one chat, over the SDK.
import { join } from "node:path"
import { repo, until } from "./stack.ts"
const { Method } = await import(join(repo, "packages/protocol/src/core.ts"))
export type Said = { id: number; from: number; text: string; edited: boolean; buttons: { id: string; text: string }[]; thread?: number; raw: any }
const plain = (v: unknown) => JSON.parse(JSON.stringify(v, (_, x) => typeof x === "bigint" ? Number(x) : x instanceof Uint8Array ? Buffer.from(x).toString("utf8") : x))
/** Every button anywhere in a message, whichever kind of block holds it. */
const buttons = (v: any, found: { id: string; text: string }[] = []) => {
  if (Array.isArray(v)) v.forEach((x) => buttons(x, found))
  else if (v && typeof v === "object") { if (typeof v.actionId === "string" && v.actionId) found.push({ id: v.actionId, text: v.text ?? v.label ?? "" }); Object.values(v).forEach((x) => buttons(x, found)) }
  return found
}
export class Talk {
  constructor(readonly person: any, readonly target: { userId: number } | { chatId: number }, readonly bot: number) {}
  private get peer() { return "userId" in this.target ? { type: { oneofKind: "user", user: { userId: BigInt(this.target.userId) } } } : { type: { oneofKind: "chat", chat: { chatId: BigInt(this.target.chatId) } } } }
  async say(text: string, extra: object = {}) { return Number((await this.person.client.sendMessage({ ...this.target, text, parseMarkdown: false, ...extra })).messageId) }
  async read(limit = 60): Promise<Said[]> {
    const r: any = await this.person.client.invokeUncheckedRaw(Method.GET_CHAT_HISTORY, { oneofKind: "getChatHistory", getChatHistory: { peerId: this.peer, limit } })
    return r.getChatHistory.messages.map((m: any) => { const raw = plain(m); return { id: raw.id, from: raw.fromId, text: raw.message ?? "", edited: !!raw.editDate, buttons: buttons(raw), thread: raw.replies?.chatId, raw } }).sort((a: Said, b: Said) => a.id - b.id)
  }
  /** Agent messages after `after`, oldest first. */
  async answers(after: number) { return (await this.read()).filter((m) => m.id > after && m.from === this.bot) }
  /** Waits until an agent message after `after` matches, then until the chat is quiet. */
  async answer(after: number, match: RegExp | ((m: Said) => boolean), ms = 60_000, quiet = 2_500): Promise<Said[]> {
    const hit = (m: Said) => typeof match === "function" ? match(m) : match.test(m.text)
    let last: Said[] = []
    await until(`an answer matching ${match}`, async () => { last = await this.answers(after); return last.some(hit) }, ms, 400)
      .catch((e) => { throw new Error(`${e.message}; the agent had said: ${JSON.stringify(last.map((m) => m.text.slice(0, 200)))}`) })
    for (let before = ""; ; await Bun.sleep(quiet)) { const now = await this.answers(after), key = JSON.stringify(now.map((m) => m.text)); if (key === before) return now; before = key }
  }
  async press(message: Said, label: RegExp) {
    const button = message.buttons.find((b) => label.test(b.text)); if (!button) throw new Error(`no button ${label} in ${JSON.stringify(message.buttons)}`)
    await this.person.client.invokeMessageAction({ ...this.target, messageId: message.id, actionId: button.id })
    return button
  }
}
