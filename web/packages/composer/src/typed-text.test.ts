import { joinUnseenDraft, type UnseenDraft } from "@inline/core-protocol"
import type { MessageID } from "@inline/ids"
import { manualTime, signal, type Signal } from "@inline/reactive"
import { describe, expect, it } from "vitest"
import { collapsed, createChatText, createComposerController, type ChatText, type ComposerController, type SendOutcome, type SendRequest } from "./index"
import type { PasteModule } from "./clipboard"

/**
 * A random person at the composers of two chats, over a scripted store: no
 * word they typed may get lost, and none may be sent twice.
 *
 * Each word is one of a kind (`⟨12⟩`), so after every step it can be looked
 * for: in the composer on screen, among the stored drafts, in a send or save
 * on its way, in an edit a chat was left with, or in a message. A word may
 * only go when the person took it out.
 *
 * The runs are the same each time. One is run again with
 * COMPOSER_SEED=<seed>, and more of them, from there, with COMPOSER_RUNS=<count>.
 * `model/property.test.ts` does the same for the document under it.
 */

const mulberry32 = (seed: number) => {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const WORD = /⟨\d+⟩/g
const wordsIn = (text: string): string[] => text.match(WORD) ?? []

type Row = { readonly text: string; readonly revision: number }
type Edit = { readonly messageId: MessageID; readonly text: string }
type Chat = { row: Row | null; shownRow: Row | null; left: Edit[]; readonly text: ChatText; readonly hasAttachments: Signal<boolean>; readonly messages: Map<MessageID, string> }
/** What the page asked of the core, answered in the order it was asked. */
type Job =
  | { readonly kind: "save"; readonly chat: Chat; readonly row: Row; readonly unseen: UnseenDraft | undefined; readonly answer: () => void }
  | { readonly kind: "send"; readonly chat: Chat; readonly request: SendRequest; readonly from: ComposerController; readonly whole: string; readonly answer: (outcome: SendOutcome) => void }

const settled = async () => {
  for (let i = 0; i < 8; i++) await Promise.resolve()
}

const run = async (seed: number, steps: number) => {
  const random = mulberry32(seed)
  const int = (n: number) => Math.floor(random() * n)
  const pick = <T>(list: readonly T[]): T => list[int(list.length)]!
  const time = manualTime()
  const chats: Chat[] = [0, 1].map(() => ({ row: null, shownRow: null, left: [], text: createChatText(), hasAttachments: signal(false), messages: new Map() }))
  const queue: Job[] = []
  const sent: string[] = []
  /** Every word typed so far that the person has not taken out again. */
  const kept = new Set<string>()
  /** Words of a message with files that were changed while it was on its way: those stay in the composer too, on purpose. */
  const both = new Set<string>()
  const log: string[] = []
  let words = 0
  let arrive: (() => void)[] = []

  /** `known`: the store has said which draft the chat has. Before that, there may be an older copy, or none. */
  const open = (chat: Chat, known = true) => {
    const { hasAttachments } = chat
    const composer: ComposerController = createComposerController({
      clock: time,
      safeUrl: () => null,
      hasAttachments,
      ...(chat.shownRow && (known || random() < 0.5) ? { initial: chat.shownRow } : {}),
      storedKnown: known,
      saveDraft: (text, _entities, revision, unseen) => new Promise<void>((answer) => queue.push({ kind: "save", chat, row: { text, revision }, unseen, answer })),
      send: async (request) => {
        // An edited message shows its new text at once.
        if (request.edit) {
          const old = wordsIn(chat.messages.get(request.edit.messageId) ?? "")
          for (const word of old) if (!request.text.includes(word)) kept.delete(word)
          chat.messages.set(request.edit.messageId, request.text)
        }
        const whole = composer.doc.peek().text
        const outcome = await new Promise<SendOutcome>((answer) => queue.push({ kind: "send", chat, request, from: composer, whole, answer }))
        if (outcome.status === "accepted" && request.kind === "send") hasAttachments.set(false)
        // Refused after the chat was left: the app keeps the edit for the next visit.
        if (outcome.status !== "accepted" && request.edit && page.composer !== composer) {
          chat.left.push({ messageId: request.edit.messageId, text: request.text })
        }
        return outcome
      },
      chatText: chat.text,
      // The module for rich text comes late; it keeps the words, and adds what the plain text has not.
      loadPaste: () =>
        new Promise<PasteModule>((resolve) =>
          arrive.push(() => resolve({ sanitizePaste: (content: { html: string }) => ({ text: `• ${content.html}`, entities: [] }) } as unknown as PasteModule)),
        ),
    })
    return { chat, composer, known }
  }
  const visit = async (chat: Chat) => {
    page = open(chat, random() < 0.8)
    if (page.known) page.composer.followStored(chat.shownRow)
    const edit = chat.left.shift()
    if (edit) page.composer.startEdit({ messageId: edit.messageId }, edit)
  }
  let page = open(chats[0]!)
  page.composer.followStored(null)

  /** Pasted without a plain text: not to be seen before the module is here. What they were pasted over goes only then. */
  let unseen: { readonly word: string; readonly over: readonly string[] }[] = []
  const pasted = new Set<ComposerController>()
  const pasteArrives = async () => {
    for (const resolve of arrive.splice(0)) resolve()
    await Promise.all([...pasted].map((composer) => composer.latePastes()))
    pasted.clear()
    await settled()
    for (const { word, over } of unseen) {
      kept.add(word)
      for (const gone of over) if (!text().includes(gone)) kept.delete(gone)
    }
    unseen = []
  }
  const text = () => page.composer.doc.peek().text
  /** A place between words. */
  const place = () => {
    const at = int(text().length + 1)
    const inside = [...text().matchAll(WORD)].find((word) => at > word.index && at < word.index + word[0].length)
    return inside ? inside.index : at
  }
  const newWord = () => `⟨${++words}⟩`
  /** What the input method holds, not yet a word. */
  let composing: string | undefined
  const compose = (next: string, done: boolean) => {
    const { anchor, focus } = page.composer.doc.peek().selection
    const at = composing === undefined ? Math.min(anchor, focus) : text().lastIndexOf(composing)
    if (at >= 0) {
      const changed = text().slice(0, at) + next + text().slice(at + (composing?.length ?? Math.abs(anchor - focus)))
      page.composer.applyDomText(changed, collapsed(at + next.length), !done)
    }
    composing = done || at < 0 ? undefined : next
  }

  /** The core takes the next request: the page first sees the changed row, then its answer. */
  const answer = async (refuse: boolean) => {
    const job = queue.shift()
    if (!job) return
    const { chat } = job
    if (job.kind === "save") {
      // The core's own rules (`writeDraft` in client/src/host/drafts.ts).
      const row = chat.row && job.unseen ? { text: joinUnseenDraft(chat.row, job.row, job.unseen).text, revision: Math.max(job.row.revision, chat.row.revision + 1) } : job.row
      if (!chat.row || chat.row.revision <= row.revision) chat.row = row.text.trim() ? row : null
    } else if (!refuse) {
      const { request } = job
      if (!request.edit) {
        sent.push(request.text)
        chat.messages.set(String(sent.length) as MessageID, request.text)
        if (chat.row && chat.row.revision <= request.revision) chat.row = null
        // With files the text waits in the composer; changed there, it stays there.
        if (job.from.sending.peek() && !job.from.doc.peek().text.startsWith(job.whole)) {
          for (const word of wordsIn(request.text)) both.add(word)
        }
      }
    }
    // A refused edit goes back to the person, who can send it as a message.
    if (refuse && job.kind === "send" && job.request.edit) for (const word of wordsIn(job.request.text)) both.add(word)
    if (chat.shownRow !== chat.row) {
      chat.shownRow = chat.row
      if (page.chat === chat && page.known) page.composer.followStored(chat.row)
    }
    if (job.kind === "save") job.answer()
    else job.answer(refuse ? { status: "rejected", reason: "storageFull" } : { status: "accepted" })
    await settled()
  }

  const check = (where: string) => {
    const found = [
      text(),
      ...chats.flatMap((chat) => [chat.row?.text ?? "", ...chat.left.map((edit) => edit.text), ...chat.messages.values()]),
      ...queue.map((job) => (job.kind === "save" ? job.row.text : job.request.text)),
      ...sent,
    ].join(" ")
    const lost = [...kept].filter((word) => !found.includes(word))
    expect(lost, `${where}: lost`).toEqual([])
    const all = wordsIn(sent.join(" "))
    expect(all.filter((word, i) => all.indexOf(word) !== i && !both.has(word)), `${where}: sent twice`).toEqual([])
  }

  const storeAnswers = () => {
    if (page.known) return
    log.push("the store answers")
    page = { ...page, known: true }
    page.composer.followStored(page.chat.shownRow)
  }

  const step = async () => {
    const { composer } = page
    const before = wordsIn(text())
    const selection = composer.doc.peek().selection
    // Typed or pasted over a selection (undo brings one back): those words are gone on purpose.
    let removes = selection.anchor !== selection.focus
    const say = (what: string) => void log.push(what)
    const choice = random()
    if (composing !== undefined && choice < 0.5) {
      const done = random() < 0.5
      compose(done ? newWord() : `${composing}ま`, done)
      say(done ? `composed ⟨${words}⟩` : "compose on")
    } else if (choice < 0.24) {
      const typed = pick(["", " ", "\n", "**"]) + newWord() + pick(["", " ", "**"])
      say(`type ${JSON.stringify(typed)}`)
      composer.insertText(typed)
    } else if (choice < 0.28) {
      say("compose")
      compose("ま", false)
    } else if (choice < 0.32) {
      const how = random()
      const word = newWord()
      say(`paste ${word}${how < 0.4 ? "" : how < 0.8 ? " with formatting" : " with only formatting"}`)
      const over = wordsIn(text().slice(Math.min(selection.anchor, selection.focus), Math.max(selection.anchor, selection.focus)))
      composer.paste({ ...(how < 0.8 ? { text: word } : {}), ...(how < 0.4 ? {} : { html: word }) })
      pasted.add(composer)
      if (!text().includes(word)) unseen.push({ word, over })
    } else if (choice < 0.36) {
      say("the paste module arrives")
      await pasteArrives()
    } else if (choice < 0.4) {
      const at = place()
      say(`caret ${at}`)
      composer.setSelection(collapsed(at))
    } else if (choice < 0.43) {
      const range = { anchor: place(), focus: place() }
      say(`delete ${range.anchor}..${range.focus}`)
      removes = true
      composer.setSelection(range)
      composer.deleteSelection()
    } else if (choice < 0.47) {
      say("undo")
      removes = true
      composer.undo()
    } else if (choice < 0.49) {
      say("redo")
      removes = true
      composer.redo()
    } else if (choice < 0.62) {
      // A send before that would drop a stored draft nobody has seen: not looked at here.
      storeAnswers()
      say(composer.editing.peek() ? "save the edit" : "send")
      void composer.send()
      await settled()
    } else if (choice < 0.65 && page.chat.messages.size > 0) {
      const [messageId, content] = pick([...page.chat.messages])
      // Words an edit takes from a message, or puts aside for another edit, are the person's own doing.
      say(`edit message ${messageId}`)
      if (composer.editing.peek()) removes = true
      composer.startEdit({ messageId }, { text: content })
    } else if (choice < 0.67 && composer.editing.peek()) {
      say("cancel the edit")
      removes = true
      composer.cancelEdit()
    } else if (choice < 0.7) {
      const on = !page.chat.hasAttachments.peek()
      say(on ? "attach a file" : "remove the file")
      if (!composer.sending.peek()) page.chat.hasAttachments.set(on)
    } else if (choice < 0.78) {
      const ms = pick([50, 299, 300, 1_000])
      say(`wait ${ms} ms`)
      time.advance(ms)
      storeAnswers()
    } else if (choice < 0.85) {
      const next = pick(chats)
      say(next === page.chat ? "close and open the chat again" : "go to the other chat")
      composing = undefined
      const editing = composer.editing.peek()
      if (editing) page.chat.left.push({ messageId: editing.messageId, text: text() })
      composer.dispose()
      await visit(next)
    } else {
      const refuse = random() < 0.4
      say(queue[0] ? `the core ${queue[0].kind === "save" ? "saves a draft" : refuse ? "refuses a send" : "takes a send"}` : "nothing to answer")
      await answer(refuse)
    }
    const now = wordsIn(text())
    if (removes) for (const word of before) if (!now.includes(word)) kept.delete(word)
    // Words are kept from the moment they are in the composer (a paste may still wait for its module).
    if (page.composer === composer) for (const word of now) kept.add(word)
  }

  try {
    for (let i = 0; i < steps; i++) {
      await step()
      check("then")
    }
    // The person stops, and leaves the chat.
    log.push("all is answered")
    if (page.composer.editing.peek()) {
      for (const word of wordsIn(text())) kept.delete(word)
      page.composer.cancelEdit()
    }
    page.composer.dispose()
    await pasteArrives()
    check("at the end")
    while (queue.length > 0) await answer(false)
    check("at the end")
    // Nothing that went out is still there to be sent again.
    const waiting = chats.flatMap((chat) => wordsIn(chat.row?.text ?? ""))
    const out = wordsIn(sent.join(" "))
    expect(waiting.filter((word) => out.includes(word) && !both.has(word)), "sent, and still a draft").toEqual([])
  } catch (error) {
    throw new Error(`seed ${seed} failed after ${log.length} steps: ${log.slice(-25).join(" | ")}\n${String(error)}`, { cause: error })
  }
}

describe("a random person in two chats", () => {
  const first = process.env["COMPOSER_SEED"]
  const runs = Number(process.env["COMPOSER_RUNS"] ?? (first === undefined ? 150 : 1))
  const seeds = Array.from({ length: runs }, (_, i) => Number(first ?? 5000) + i)

  it(`loses no word and sends none twice (${seeds.length} seeds × 150 steps)`, async () => {
    for (const seed of seeds) await run(seed, 150)
  }, 30_000 + runs * 200)
})
