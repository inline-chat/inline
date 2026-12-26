import { draftWithout, type UnseenDraft } from "@inline/core-protocol"
import type { MessageID } from "@inline/ids"
import { batch, browserClock, computed, signal, type Clock, type ReadSignal } from "@inline/reactive"
import {
  activeMarks,
  applyBoldShortcut,
  canRedo,
  canUndo,
  collapsed,
  createDoc,
  deleteBackward,
  deleteForward,
  deleteRange,
  deleteSelection,
  detectTrigger,
  diffText,
  emptyHistory,
  entityKind,
  expandRange,
  insertAtom,
  insertContent,
  insertLineBreak,
  insertText,
  isMarkActive,
  markBoundary,
  record,
  redo as redoStep,
  removeLink,
  replace,
  replaceRange,
  sameTrigger,
  selectAll,
  selectionRange,
  setLink,
  setSelection,
  sliceContent,
  toggleMark,
  trimmedContent,
  undo as undoStep,
  type AtomSpec,
  type ComposerEntity,
  type DeleteUnit,
  type DocState,
  type EditKind,
  type History,
  type HistoryOptions,
  type Mark,
  type MarkType,
  type Range,
  type Selection,
  type Trigger,
} from "./model"
import { keyCommand, type AutocompleteKey, type KeyInput, type Platform, type SendKey } from "./keys"
import { loadPasteModule, pasteModuleIfLoaded, type PasteModule } from "./clipboard"
import {
  documentClipboard,
  plainContent,
  quickPaste,
  type ClipboardContent,
  type HtmlParser,
  type InternalClipboard,
  type PastedContent,
  type UrlPolicy,
} from "./internal"

/**
 * The composer controller: the document, its history and everything around
 * it (send, reply, edit, drafts, autocomplete, keys), framework-free. A view
 * reads its signals through the reactive bindings; the DOM binding
 * (`attachComposer`) feeds it input and renders its document.
 */

export type ReplyTarget = { messageId: MessageID }
export type EditTarget = { messageId: MessageID }

export type SendRequest = {
  kind: "send" | "edit"
  /** Trimmed text and the entities that go with it. */
  text: string
  entities: ComposerEntity[]
  /** The document revision that was sent; the draft revision it consumes. */
  revision: number
  replyTo?: ReplyTarget
  edit?: EditTarget
  /** Send without notifying the recipients. Set by the host, not the controller. */
  silent?: boolean
}

/**
 * `accepted` means the intent was committed durably (for a send: with the
 * optimistic row and the consumption of the draft revision, in one
 * transaction). Anything else puts the text back in the composer.
 */
export type SendOutcome = { status: "accepted" } | { status: "rejected"; reason?: string }

export type AutocompleteItem =
  | { kind: "mention"; atom: AtomSpec; label: string }
  | { kind: "emoji"; text: string }
  | { kind: "command"; text: string }

export type ComposerOptions = {
  /**
   * Commit the message. Text leaves the composer at once and comes back if this
   * does not report `accepted`; an edit or a message with files stays until it does.
   */
  send: (request: SendRequest) => Promise<SendOutcome> | SendOutcome
  /**
   * Persist the draft. Called after a pause in typing and on flush; not while editing a message.
   * `unseen`: the stored draft is not known yet, so this one has to be joined to it.
   */
  saveDraft?: (text: string, entities: ComposerEntity[], revision: number, unseen?: UnseenDraft) => void
  /** The link allowlist from `chat-ui`, for paste and `setLink`. */
  safeUrl: UrlPolicy
  /** A draft to start from, restored synchronously. */
  initial?: { text: string; entities?: readonly ComposerEntity[]; revision: number }
  /**
   * False while the app does not know yet which draft is stored (it is still starting, or the
   * chat just opened): `initial` may be an older copy, or missing. Nothing is saved over the
   * stored draft until the first `followStored`. Default true.
   */
  storedKnown?: boolean
  clock?: Clock
  /** Start: 300 ms. */
  draftDebounceMs?: number
  sendKey?: SendKey | ReadSignal<SendKey>
  platform?: Platform
  history?: HistoryOptions
  /** Up in an empty composer. Return true if an edit started. */
  onEditLast?: () => boolean
  /** Arrow, Enter, Tab and Escape while a trigger is active. Return true if the list handled it. */
  onAutocompleteKey?: (key: AutocompleteKey, trigger: Trigger) => boolean
  /** Mod+K. */
  onRequestLink?: () => void
  /** Files pasted or dropped. Attachments are not part of this package yet. */
  onFiles?: (files: readonly File[]) => void
  /** The composer that shows this chat now, after this one was disposed: a message refused late goes back into it. */
  heir?: () => ComposerHeir | undefined
  /** Something other than text that makes the message sendable (attachments). */
  hasAttachments?: ReadSignal<boolean>
  /** HTML parser for paste; see `defaultHtmlParser`. */
  parseHtml?: HtmlParser
  /**
   * Writes and recognizes the composer's own clipboard payloads (`./internal`).
   * Default `documentClipboard` (this document only); the app passes one keyed
   * per browser so its tabs honor each other's copies.
   */
  clipboard?: InternalClipboard
  /** Loads the HTML paste module. Default `loadPasteModule` (tests inject one). */
  loadPaste?: () => Promise<PasteModule>
}

/** Where an offset of `before` is after one change; at the change's start it stays before inserted text. */
const mapOffset = (offset: number, change: { from: number; to: number; inserted: string } | null): number => {
  if (!change || offset <= change.from) return offset
  if (offset >= change.to) return offset + change.inserted.length - (change.to - change.from)
  return change.from + change.inserted.length
}

export type ComposerController = ReturnType<typeof createComposerController>

/** The part of a composer that takes a message back (`ComposerOptions.heir`). */
export type ComposerHeir = {
  takeBack(sent: DocState, replyTo: ReplyTarget | undefined, reason: string | undefined): void
}

/** What the core stores no draft for. */
const isBlank = (state: DocState): boolean => state.entities.length === 0 && state.text.trim().length === 0

const isSignal = <T>(value: T | ReadSignal<T> | undefined): value is ReadSignal<T> =>
  typeof value === "object" && value !== null && "peek" in value

export const createComposerController = (options: ComposerOptions) => {
  const clock = options.clock ?? browserClock()
  const debounceMs = options.draftDebounceMs ?? 300
  const platform = options.platform ?? "other"
  const sendKey: ReadSignal<SendKey> = isSignal(options.sendKey) ? options.sendKey : signal(options.sendKey ?? "enter")

  const initial = options.initial
    ? createDoc({ text: options.initial.text, entities: options.initial.entities ?? [], revision: options.initial.revision })
    : createDoc()
  const doc = signal<DocState>(initial)
  const history = signal<History>(emptyHistory())
  const reply = signal<ReplyTarget | null>(null)
  const editing = signal<EditTarget | null>(null)
  const sending = signal(false)
  const error = signal<string | null>(null)
  const dismissed = signal<Trigger | null>(null)
  /** The origin of the last document change; the DOM binding skips re-rendering its own read-back. */
  let lastOrigin: "dom" | "model" = "model"

  let stash: { doc: DocState; history: History } | null = null
  let lastSaved = initial.revision
  /**
   * The stored draft revision this composer's content answers to: restored, saved or sent from here.
   * 0 once nothing is stored: revisions are counted per tab, so the next draft may start lower.
   */
  let synced = initial.revision
  /** Saves from here the store has not shown yet. A row that matches one is an echo, not another tab's draft. */
  let own: { readonly revision: number; readonly text: string }[] = []
  /** The last save made before the store answered: it may be in the first draft the store shows. */
  let savedUnseen: string | undefined
  let sendsInFlight = 0
  /** The stored draft last seen by `followStored` (null: there was none; undefined: the store has not answered). */
  let stored: number | null | undefined = options.storedKnown === false ? undefined : null
  /** The start of the document that came back from refused sends, in the order they were sent. */
  let returned = ""
  let saveTimer: unknown = null
  let disposed = false

  // -------------------------------------------------------------------------
  // Derived state

  const trigger = computed(() => detectTrigger(doc.get()), { equals: sameTrigger })
  const autocomplete = computed<Trigger | null>(() => {
    const current = trigger.get()
    const gone = dismissed.get()
    if (!current) return null
    if (gone && gone.kind === current.kind && gone.range.from === current.range.from) return null
    return current
  })
  const canSend = computed(() => {
    if (sending.get()) return false
    if (/\S/u.test(doc.get().text)) return true
    return !editing.get() && (options.hasAttachments?.get() ?? false)
  })
  const marks = computed<Mark[]>(() => {
    const d = doc.get()
    return activeMarks(d, selectionRange(d.selection))
  }, {
    equals: (a, b) => a.length === b.length && a.every((m, i) => m.type === b[i]?.type && m.url === b[i]?.url),
  })
  const undoable = computed(() => canUndo(history.get()))
  const redoable = computed(() => canRedo(history.get()))

  // -------------------------------------------------------------------------
  // Drafts

  const saveNow = () => {
    if (saveTimer !== null) {
      clock.clearTimeout(saveTimer)
      saveTimer = null
    }
    if (editing.peek() || !options.saveDraft) return
    const current = doc.peek()
    if (current.revision === lastSaved) return
    lastSaved = current.revision
    store(current)
  }

  const store = (draft: DocState) => {
    const blank = isBlank(draft)
    if (!blank) own.push({ revision: draft.revision, text: draft.text })
    synced = blank && stored === null ? 0 : draft.revision
    if (stored !== undefined) {
      options.saveDraft?.(draft.text, [...draft.entities], draft.revision)
      return
    }
    const unseen = { from: initial.text, ...(savedUnseen === undefined ? {} : { saved: savedUnseen }) }
    savedUnseen = draft.text
    options.saveDraft?.(draft.text, [...draft.entities], draft.revision, unseen)
  }

  /** The core committed a send made from `revision`, and dropped the stored draft with it. */
  const consumed = (revision: number) => {
    own = own.filter((save) => save.revision > revision)
    if (synced === revision || (stored === null && sendsInFlight === 0)) synced = 0
  }

  const scheduleSave = () => {
    if (disposed || editing.peek() || !options.saveDraft) return
    if (doc.peek().revision === lastSaved) return
    if (saveTimer !== null) clock.clearTimeout(saveTimer)
    // Saving now could replace a stored draft this composer has not shown: the first `followStored` schedules it.
    if (stored === undefined) return
    saveTimer = clock.setTimeout(() => {
      saveTimer = null
      saveNow()
    }, debounceMs)
  }

  const cancelSave = () => {
    if (saveTimer !== null) clock.clearTimeout(saveTimer)
    saveTimer = null
  }

  // -------------------------------------------------------------------------
  // Applying changes

  const setDoc = (next: DocState, origin: "dom" | "model") => {
    const before = doc.peek()
    if (next === before) return
    lastOrigin = origin
    // The dismissed trigger was deleted: typed again, it offers its list again.
    const at = dismissed.peek()?.range.from
    if (at !== undefined && next.text[at] !== before.text[at]) dismissed.set(null)
    doc.set(next)
    if (next.revision !== before.revision) {
      error.set(null)
      scheduleSave()
    }
  }

  /** `**bold**` just closed: bold, as a step of its own. */
  const runShortcut = () => {
    const now = doc.peek()
    const bolded = now.text.charCodeAt(now.selection.focus - 1) === 42 ? applyBoldShortcut(now) : now
    if (bolded === now) return
    history.set(record(history.peek(), now, bolded, "structural", clock.now(), options.history))
    setDoc(bolded, "model")
  }

  /** Apply an edit, record it in the history, and run the bold shortcut after typing. */
  const commit = (next: DocState, kind: EditKind, origin: "dom" | "model" = "model") => {
    const before = doc.peek()
    if (next === before) return false
    batch(() => {
      history.set(record(history.peek(), before, next, kind, clock.now(), options.history))
      setDoc(next, origin)
      if (kind === "typing") runShortcut()
    })
    return true
  }

  const edit = (fn: (state: DocState) => DocState, kind: EditKind) => commit(fn(doc.peek()), kind)

  // -------------------------------------------------------------------------
  // Commands

  /**
   * An edit leaves the composer at once too, so what is typed next is the next message and not
   * part of the edit. A refused edit opens again, with that text waiting behind it as a draft.
   */
  const editAtOnce = async (target: EditTarget, content: { text: string; entities: readonly ComposerEntity[] }, request: SendRequest) => {
    finishEdit()
    const outcome = await settled(request)
    if (outcome.status === "accepted") return true
    if (disposed) return false
    batch(() => {
      // Another message is being edited by now: this one's text is kept with the draft.
      if (editing.peek()) return takeBack(createDoc(content), undefined, outcome.reason)
      startEdit(target, content)
      error.set(outcome.reason ?? "rejected")
    })
    return false
  }

  const send = async (): Promise<boolean> => {
    if (!canSend.peek()) return false
    const current = doc.peek()
    const content = trimmedContent(current)
    const replyTo = reply.peek()
    const target = editing.peek()
    const request: SendRequest = {
      kind: target ? "edit" : "send",
      text: content.text,
      entities: content.entities,
      revision: current.revision,
    }
    if (replyTo && !target) request.replyTo = replyTo
    if (target) {
      request.edit = target
      return editAtOnce(target, content, request)
    }
    // Text goes at once, as on the Mac: the composer is empty in the frame the message appears in.
    if (!(options.hasAttachments?.peek() ?? false)) return sendAtOnce(current, request)
    // With files the core has to take each one first: those keep the composer until the answer.
    //
    // The send commits this revision and the core consumes the draft with it: no
    // save of it may land after, including a flush while the send is in flight
    // (a chat switch, pagehide), which would write the sent text back as a draft.
    const savedBefore = lastSaved
    cancelSave()
    lastSaved = current.revision
    synced = current.revision
    sending.set(true)
    const outcome = await settled(request)
    // An edit started meanwhile has the composer: the message waits behind it.
    const behind = editing.peek() ? stash : null
    if (disposed) {
      const now = behind ? behind.doc : doc.peek()
      const changed = now.revision !== current.revision
      if (outcome.status === "accepted") {
        // What was typed after it was saved when the chat was left, with the sent text in front.
        // A composer that shows the chat again has that text, and maybe more by now.
        const rest = changed && !options.heir?.() ? withoutSent(now, current) : null
        if (rest) store(rest)
        return true
      }
      // Kept until now, so leaving the chat did not save it. Text typed after it was saved then, with it in front.
      if (!changed) returnLate(current, replyTo ?? undefined, outcome.reason)
      return false
    }
    batch(() => {
      sending.set(false)
      if (outcome.status !== "accepted") error.set(outcome.reason ?? "rejected")
      if (behind) {
        // Edits save nothing, so what is left of it is saved here.
        const rest = outcome.status === "accepted" ? withoutSent(behind.doc, current) : behind.doc
        if (!rest) return
        stash = { doc: rest, history: emptyHistory() }
        store(rest)
        return
      }
      if (outcome.status !== "accepted") {
        // Nothing was consumed: the text is a draft again.
        if (lastSaved === current.revision) lastSaved = savedBefore
        scheduleSave()
        return
      }
      const now = doc.peek()
      if (now.revision !== current.revision) {
        // The user kept typing while the intent was committed. What they typed
        // after the sent text stays and the sent text goes, so a second Return
        // does not send it again. A change inside the sent text keeps
        // everything: nothing typed is lost.
        const rest = withoutSent(now, current)
        if (rest) {
          history.set(emptyHistory())
          reply.set(null)
          dismissed.set(null)
          setDoc(rest, "model")
        }
        scheduleSave()
        return
      }
      clearSent(current)
    })
    if (outcome.status === "accepted") consumed(current.revision)
    return outcome.status === "accepted"
  }

  /** `now` without the sent text it still starts with; null when that text was changed. */
  const withoutSent = (now: DocState, sent: DocState): DocState | null => {
    if (!now.text.startsWith(sent.text)) return null
    let cut = sent.text.length
    while (cut < now.text.length && /\s/u.test(now.text[cut]!)) cut++
    return deleteRange(now, { from: 0, to: cut })
  }

  const settled = async (request: SendRequest): Promise<SendOutcome> => {
    sendsInFlight++
    try {
      return await options.send(request)
    } catch {
      return { status: "rejected", reason: "failed" }
    } finally {
      sendsInFlight--
    }
  }

  /** Empty the composer after (or as) its content was sent. The core consumes the stored draft with the send, so nothing is saved. */
  const clearSent = (sent: DocState) => {
    cancelSave()
    const cleared = createDoc({ revision: sent.revision + 1 })
    lastSaved = cleared.revision
    synced = sent.revision
    returned = ""
    history.set(emptyHistory())
    reply.set(null)
    dismissed.set(null)
    setDoc(cleared, "model")
  }

  /**
   * Send text: the composer empties now and `sent` stays in memory until the
   * core has committed it. A refused send puts it back.
   */
  const sendAtOnce = async (sent: DocState, request: SendRequest): Promise<boolean> => {
    batch(() => clearSent(sent))
    const outcome = await settled(request)
    if (outcome.status === "accepted") {
      consumed(sent.revision)
      return true
    }
    if (disposed) returnLate(sent, request.replyTo, outcome.reason)
    else takeBack(sent, request.replyTo, outcome.reason)
    return false
  }

  /** `sent` in front of what was typed since, and after what came back before it. The caret stays with the typing. */
  const withUnsent = (now: DocState, sent: DocState): DocState => {
    if (now.text.length === 0) {
      returned = sent.text
      return { ...sent, revision: now.revision + 1, pendingMarks: null }
    }
    const at = returned.length > 0 && now.text.startsWith(returned) ? returned.length : 0
    const last = at === now.text.length
    const shift = at > 0 ? 1 : 0
    const text = at > 0 ? `\n${sent.text}` : `${sent.text}\n`
    const entities = sent.entities.map((entity) => ({ ...entity, offset: entity.offset + shift }))
    const merged = replaceRange(now, { from: at, to: at }, { text, entities }, { inheritMarks: false })
    returned = merged.text.slice(0, at + shift + sent.text.length)
    const moved = (offset: number) => (offset > at || (offset === at && !last) ? offset + text.length : offset)
    return last ? merged : setSelection(merged, { anchor: moved(now.selection.anchor), focus: moved(now.selection.focus) })
  }

  /** Put a refused message back into this composer, and say why it is here. */
  const takeBack = (sent: DocState, replyTo: ReplyTarget | undefined, reason: string | undefined) => {
    batch(() => {
      if (editing.peek() && stash) {
        // An edit has the composer: the text waits with the draft behind it, saved now (edits save nothing).
        const merged = withUnsent(stash.doc, sent)
        stash = { doc: merged, history: emptyHistory() }
        store(merged)
      } else {
        const now = doc.peek()
        if (replyTo && now.text.length === 0 && !reply.peek()) reply.set(replyTo)
        history.set(emptyHistory())
        setDoc(withUnsent(now, sent), "model")
      }
      error.set(reason ?? "rejected")
    })
  }

  /** A message refused after the chat was left: back into the composer that shows the chat now, or its draft. */
  const returnLate = (sent: DocState, replyTo: ReplyTarget | undefined, reason: string | undefined) => {
    const heir = options.heir?.()
    if (heir) return heir.takeBack(sent, replyTo, reason)
    const behind = editing.peek() ? stash : null
    const now = behind ? behind.doc : doc.peek()
    // Still there, as with files (the caret may have moved): not put in front of itself.
    const merged = now.revision === sent.revision ? now : withUnsent(now, sent)
    // Kept here too, so the next refusal adds to it.
    if (behind) stash = { doc: merged, history: emptyHistory() }
    else doc.set(merged)
    store(merged)
  }

  /**
   * What was typed before the store answered, with the stored draft it could not show: after that
   * draft, or after the newer copy of the one it continued. A change inside an older copy stands as it is.
   */
  const joined = (now: DocState, draft: { text: string; entities?: readonly ComposerEntity[] }): DocState => {
    const before = savedUnseen === undefined ? draft : draftWithout(draft, initial.text, savedUnseen)
    const content = { text: before.text, entities: before.entities ?? [] }
    if (initial.text.length === 0) return withUnsent(now, createDoc(content))
    if (!now.text.startsWith(initial.text)) return now
    const next = replaceRange(now, { from: 0, to: initial.text.length }, content, { inheritMarks: false })
    const moved = (offset: number) => Math.max(0, offset + next.text.length - now.text.length)
    return setSelection(next, { anchor: moved(now.selection.anchor), focus: moved(now.selection.focus) })
  }

  /**
   * The stored draft of this chat, now and on every change (null: none).
   * Another tab can have the same chat open, so the rule is: typing here that
   * is not saved yet wins and is saved over the stored draft; otherwise this
   * composer shows what is stored, and empties when the draft it shows is
   * gone (sent or cleared elsewhere). The first answer of a store that was
   * still starting replaces nothing typed and nothing stored (`joined`).
   */
  const followStored = (draft: { text: string; entities?: readonly ComposerEntity[]; revision: number } | null) => {
    const before = stored
    const first = before === undefined
    stored = draft?.revision ?? null
    const shown = synced
    const unseen = own
    // Held back until now.
    if (first) scheduleSave()
    if (draft) {
      const echo = own.some((save) => save.revision === draft.revision && save.text === draft.text)
      own = own.filter((save) => save.revision > draft.revision)
      if (echo) {
        synced = Math.max(synced, draft.revision)
        return
      }
    } else if (sendsInFlight === 0) {
      // While a send is on its way the row may come back (a core change): `consumed` resets it then.
      synced = 0
    }
    // The send in flight settles the content itself.
    if (disposed || sending.peek()) return
    const behind = editing.peek() ? stash : null
    if (editing.peek() && !behind) return
    const current = behind ? behind.doc : doc.peek()
    // Also a save the store never showed: it was refused for a draft of a higher revision that nobody saw here.
    const unsaved = !behind && (current.revision !== lastSaved || unseen.some((save) => save.revision === current.revision))
    let next: DocState
    if (draft) {
      if (draft.revision <= synced) return
      if (unsaved) {
        const kept = first ? joined(current, draft) : current
        // The store keeps the higher revision: move past it, so this text is saved over it and a send consumes it.
        if (kept !== current || kept.revision <= draft.revision) {
          setDoc({ ...kept, revision: Math.max(kept.revision, draft.revision + 1) }, "model")
        }
        return
      }
      synced = draft.revision
      next = createDoc({
        text: draft.text,
        entities: draft.entities ?? [],
        revision: Math.max(draft.revision, current.revision + 1),
      })
    } else {
      if (unsaved || before === null || (!first && before !== shown) || current.text.length === 0) return
      next = createDoc({ revision: current.revision + 1 })
    }
    if (behind) {
      stash = { doc: next, history: emptyHistory() }
      return
    }
    lastSaved = next.revision
    batch(() => {
      history.set(emptyHistory())
      dismissed.set(null)
      setDoc(next, "model")
    })
  }

  const finishEdit = () => {
    const saved = stash
    stash = null
    batch(() => {
      editing.set(null)
      const current = doc.peek()
      const restored = saved
        ? { ...saved.doc, revision: current.revision + 1, pendingMarks: null }
        : createDoc({ revision: current.revision + 1 })
      // Identical to the draft saved before the edit started. A message on its way with files was not saved.
      if (!sending.peek()) lastSaved = restored.revision
      history.set(saved?.history ?? emptyHistory())
      setDoc(restored, "model")
    })
  }

  const startEdit = (target: EditTarget, content: { text: string; entities?: readonly ComposerEntity[] }) => {
    if (!editing.peek()) {
      saveNow()
      stash = { doc: doc.peek(), history: history.peek() }
    }
    const current = doc.peek()
    batch(() => {
      editing.set(target)
      reply.set(null)
      history.set(emptyHistory())
      setDoc(createDoc({ text: content.text, entities: content.entities ?? [], revision: current.revision + 1 }), "model")
    })
  }

  const acceptAutocomplete = (item: AutocompleteItem): boolean => {
    const active = autocomplete.peek()
    if (!active) return false
    const state = doc.peek()
    let next: DocState
    if (item.kind === "mention") {
      next = insertAtom(state, item.atom, item.label, { range: active.range })
    } else if (item.kind === "emoji") {
      next = replaceRange(state, active.range, { text: item.text })
    } else {
      const text = item.text.startsWith("/") ? item.text : `/${item.text}`
      next = replaceRange(state, active.range, {
        text: `${text} `,
        entities: [{ type: "botCommand", offset: 0, length: text.length }],
      })
    }
    return commit(next, "structural")
  }

  const handleKeyDown = (input: KeyInput): boolean => {
    const state = doc.peek()
    const active = autocomplete.peek()
    const command = keyCommand(input, {
      platform,
      sendKey: sendKey.peek(),
      autocomplete: active !== null,
      empty: state.text.length === 0,
    })
    if (!command) return false
    switch (command.kind) {
      case "autocomplete": {
        if (!active) return false
        if (options.onAutocompleteKey?.(command.key, active)) return true
        if (command.key === "dismiss") {
          dismissed.set(active)
          return true
        }
        // Not handled by a list: fall through to the plain meaning of the key.
        const plainCommand = keyCommand(input, {
          platform,
          sendKey: sendKey.peek(),
          autocomplete: false,
          empty: state.text.length === 0,
        })
        if (plainCommand?.kind === "send") {
          void send()
          return true
        }
        if (plainCommand?.kind === "newline") {
          edit(insertLineBreak, "structural")
          return true
        }
        return false
      }
      case "send":
        void send()
        return true
      case "newline":
        edit(insertLineBreak, "structural")
        return true
      case "editLast":
        if (editing.peek()) return false
        return options.onEditLast?.() ?? false
      case "escape":
        if (editing.peek()) {
          cancelEdit()
          return true
        }
        if (reply.peek()) {
          reply.set(null)
          return true
        }
        return false
      case "undo":
        undo()
        return true
      case "redo":
        redo()
        return true
      case "toggleMark":
        toggleFormat(command.mark)
        return true
      case "link":
        if (!options.onRequestLink) return false
        options.onRequestLink()
        return true
    }
  }

  const undo = () => {
    const result = undoStep(history.peek(), doc.peek())
    if (!result) return false
    batch(() => {
      history.set(result.history)
      setDoc(result.state, "model")
    })
    return true
  }

  const redo = () => {
    const result = redoStep(history.peek(), doc.peek())
    if (!result) return false
    batch(() => {
      history.set(result.history)
      setDoc(result.state, "model")
    })
    return true
  }

  const toggleFormat = (mark: MarkType | Mark) => {
    const before = doc.peek()
    const next = toggleMark(before, mark)
    if (next === before) return
    if (next.revision === before.revision) {
      // Pending marks at a caret: not an edit, but typing after it is a new step.
      batch(() => {
        history.set(markBoundary(history.peek()))
        setDoc(next, "model")
      })
      return
    }
    commit(next, "structural")
  }

  const cancelEdit = () => {
    if (editing.peek()) finishEdit()
  }

  /**
   * Read back a change the browser made to the text (typing, IME, spelling
   * correction). The model decides entities; the binding re-renders a line
   * only if the browser's DOM differs from what the model renders.
   *
   * `composing`: an input method still holds the text and will change it again.
   */
  const applyDomText = (text: string, selection: Selection, composing = false) => {
    const now = doc.peek()
    // Changed by something else since: what follows is measured from there.
    if (composition && composition.revision !== now.revision) composition = null
    const held = composition
    composition = null
    if (held && text === now.text) {
      selectFromDom(selection)
      if (composing) composition = held
      else batch(runShortcut)
      return
    }
    const before = held?.before ?? now
    const caret = selection.anchor === selection.focus ? selection.focus : undefined
    const change = diffText(before.text, text, caret)
    if (!change) {
      if (held) {
        // Composed and taken away again: as if nothing was typed.
        batch(() => {
          history.set(held.history)
          setDoc(setSelection({ ...before, revision: now.revision + 1 }, selection), "dom")
        })
      } else selectFromDom(selection)
      return
    }
    const range = expandRange(before, { from: change.from, to: change.to })
    const typingAtCaret =
      change.from === change.to &&
      before.selection.anchor === before.selection.focus &&
      before.selection.focus === change.from
    const marksFor = activeMarks(before, range)
    let next = replace(before, range, { text: change.inserted, marks: marksFor }, { keepPendingMarks: typingAtCaret })
    // The DOM's selection wins when it is consistent with the new text.
    next = setSelectionKeepingPending(next, selection, typingAtCaret)
    const kind: EditKind =
      change.inserted === ""
        ? "deleting"
        : change.from === change.to && !change.inserted.includes("\n")
          ? "typing"
          : "structural"
    if (!held && !composing) {
      commit(next, kind, "dom")
      return
    }
    const steps = held?.history ?? history.peek()
    batch(() => {
      history.set(record(steps, before, next, kind, clock.now(), options.history))
      setDoc({ ...next, revision: now.revision + 1 }, "dom")
      if (!composing && kind === "typing") runShortcut()
    })
    if (composing) composition = { before, history: steps, revision: now.revision + 1 }
  }

  /**
   * What the text was before the input method started on it. An input method changes a word many times;
   * each change is measured from here, so the word takes the format at the caret and is one step to undo.
   */
  let composition: { readonly before: DocState; readonly history: History; readonly revision: number } | null = null

  const setSelectionKeepingPending = (state: DocState, selection: Selection, keep: boolean): DocState => {
    const moved = setSelection(state, selection)
    return keep && moved !== state ? { ...moved, pendingMarks: state.pendingMarks } : moved
  }

  const selectFromDom = (selection: Selection) => {
    const before = doc.peek()
    const next = setSelection(before, selection)
    if (next === before) return
    batch(() => {
      history.set(markBoundary(history.peek()))
      setDoc(next, "dom")
    })
  }

  // -------------------------------------------------------------------------
  // Paste and drop. Plain text and the composer's own payloads insert at once;
  // HTML needs the paste module, loaded on first use. A paste that arrives
  // before it is parsed late and inserted where the caret was when it was
  // pasted, with everything typed meanwhile kept after it (in order).

  const clipboard = options.clipboard ?? documentClipboard
  let pasteModule: PasteModule | null = options.loadPaste ? null : pasteModuleIfLoaded()
  /** Late pastes, in the order they arrived. */
  let lateQueue: Promise<void> = Promise.resolve()
  let latePending = 0

  const parseNow = (content: ClipboardContent, plain: boolean): PastedContent | null => {
    const quick = quickPaste(content, { safeUrl: options.safeUrl, plain, clipboard })
    if (quick) return quick
    pasteModule ??= options.loadPaste ? pasteModule : pasteModuleIfLoaded()
    if (!pasteModule) return null
    return pasteModule.sanitizePaste(content, {
      safeUrl: options.safeUrl,
      clipboard,
      ...(options.parseHtml ? { parseHtml: options.parseHtml } : {}),
    })
  }

  /** Parse when the module is here, then insert `range` of `before` mapped onto the current document. */
  const insertLate = (content: ClipboardContent, before: DocState, range: Range, moveFrom?: Range) => {
    latePending += 1
    const module = (options.loadPaste ?? loadPasteModule)()
    lateQueue = lateQueue
      .then(() => module)
      .then(
        (module) => {
          pasteModule = module
          if (disposed) return
          const parsed = module.sanitizePaste(content, {
            safeUrl: options.safeUrl,
            clipboard,
            ...(options.parseHtml ? { parseHtml: options.parseHtml } : {}),
          })
          if (parsed.text === "") return
          const now = doc.peek()
          if (now.revision === before.revision && sameSelectionOf(now, before)) {
            if (moveFrom) applyDrop(parsed, range.from, moveFrom)
            else commit(replaceRange(now, range, parsed), "structural")
            return
          }
          // The text changed meanwhile: put the paste where it was asked for.
          const change = diffText(before.text, now.text, now.selection.focus)
          const from = mapOffset(range.from, change)
          // Typed over what was selected for the paste: that is gone already, and what was typed stays.
          const typedOver = change !== null && change.from < range.to && range.from < change.to + change.inserted.length
          const to = typedOver ? from : Math.max(from, mapOffset(range.to, change))
          const inserted = replaceRange(now, { from, to }, parsed)
          const grow = inserted.text.length - now.text.length
          const keep = (offset: number) => (offset >= to ? offset + grow : offset <= from ? offset : from + parsed.text.length)
          commit(setSelection(inserted, { anchor: keep(now.selection.anchor), focus: keep(now.selection.focus) }), "structural")
        },
        () => {
          // The module could not load: the plain text is still the user's.
          if (disposed) return
          const fallback = content.text ? plainContent({ text: content.text }) : null
          if (fallback && fallback.text !== "") commit(insertContent(doc.peek(), fallback), "structural")
        },
      )
      .finally(() => {
        latePending -= 1
      })
  }

  const sameSelectionOf = (a: DocState, b: DocState) =>
    a.selection.anchor === b.selection.anchor && a.selection.focus === b.selection.focus

  /**
   * One address pasted over words links the words, as on the Mac. Another address is replaced
   * (linked, it would show one place and lead to another), and so are a mention and code.
   * With its scheme only: `package.json` and `user.id` read as addresses too, and are mostly not.
   */
  const linkSelection = (text: string): boolean => {
    const address = text.trim()
    const { from, to } = selectionRange(doc.peek().selection)
    const words = doc.peek().text.slice(from, to).trim()
    if (!/^[a-z][a-z0-9+.-]*:\/\/\S+$/i.test(address) || words === "" || options.safeUrl(words)) return false
    const url = options.safeUrl(address)
    const fixed = doc.peek().entities.some(
      (e) => (entityKind(e.type) === "atom" || e.type === "code" || e.type === "pre") && e.offset < to && from < e.offset + e.length,
    )
    // The caret goes after the link: the next word is not typed over it.
    return url !== null && !fixed && edit((s) => setSelection(setLink(s, url), collapsed(to)), "structural")
  }

  /** Returns true when the paste was taken (inserted now, or queued until the paste module arrives). */
  const paste = (content: ClipboardContent, pasteOptions: { plain?: boolean } = {}) => {
    if (!pasteOptions.plain && content.text && linkSelection(content.text)) return true
    const parsed = parseNow(content, pasteOptions.plain === true)
    if (parsed) {
      if (parsed.text === "") return false
      return edit((state) => insertContent(state, parsed), "structural")
    }
    const before = doc.peek()
    insertLate(content, before, selectionRange(before.selection))
    return true
  }

  const applyDrop = (parsed: PastedContent, at: number, moveFrom?: Range) => {
    let state = doc.peek()
    let target = at
    if (moveFrom) {
      const source = expandRange(state, moveFrom)
      if (target > source.from && target < source.to) return false
      state = deleteRange(state, source)
      if (target >= source.to) target -= source.to - source.from
    }
    state = setSelection(state, collapsed(target))
    const point = selectionRange(state.selection)
    return commit(replaceRange(state, point, parsed), "structural")
  }

  /** Insert text or content dropped at `at`; `moveFrom` when it was dragged from inside the composer. */
  const drop = (content: ClipboardContent, at: number, moveFrom?: Range) => {
    const parsed = parseNow(content, false)
    if (parsed) {
      if (parsed.text === "") return false
      return applyDrop(parsed, at, moveFrom)
    }
    insertLate(content, doc.peek(), { from: at, to: at }, moveFrom)
    return true
  }

  const dispose = () => {
    if (disposed) return
    saveNow()
    disposed = true
  }

  return {
    // State
    doc: doc as ReadSignal<DocState>,
    canSend,
    autocomplete,
    reply: reply as ReadSignal<ReplyTarget | null>,
    editing: editing as ReadSignal<EditTarget | null>,
    sending: sending as ReadSignal<boolean>,
    error: error as ReadSignal<string | null>,
    marks,
    canUndo: undoable,
    canRedo: redoable,
    platform,
    sendKey,
    /** Whether the last document change came from DOM read-back. For the binding. */
    lastChangeFromDom: () => lastOrigin === "dom",

    // Text
    insertText: (text: string) => edit((s) => insertText(s, text), "typing"),
    insertLineBreak: () => edit(insertLineBreak, "structural"),
    deleteBackward: (unit: DeleteUnit = "grapheme") => edit((s) => deleteBackward(s, unit), "deleting"),
    deleteForward: (unit: DeleteUnit = "grapheme") => edit((s) => deleteForward(s, unit), "deleting"),
    deleteSelection: () => edit(deleteSelection, "structural"),
    /** Apply any model operation as one history step. */
    apply: (fn: (state: DocState) => DocState, kind: EditKind = "structural") => edit(fn, kind),
    applyDomText,
    setSelection: selectFromDom,
    selectAll: () => selectFromDom(selectAll(doc.peek()).selection),
    selectedContent: () => sliceContent(doc.peek()),

    // Formatting
    toggleMark: toggleFormat,
    isMarkActive: (type: MarkType) => isMarkActive(doc.peek(), type),
    /** Link the selection. Returns false if the URL policy refuses it. */
    setLink: (url: string, label?: string) => {
      const safe = options.safeUrl(url)
      if (!safe) return false
      return edit((s) => setLink(s, safe, label), "structural")
    },
    removeLink: () => edit(removeLink, "structural"),

    // Autocomplete
    acceptAutocomplete,
    dismissAutocomplete: () => {
      const active = autocomplete.peek()
      if (active) dismissed.set(active)
    },
    insertAtom: (atom: AtomSpec, label: string) => edit((s) => insertAtom(s, atom, label), "structural"),

    // History
    undo,
    redo,

    // Clipboard
    paste,
    drop,
    /** The composer's own clipboard payload for this content (copy, cut, drag). */
    clipboardPayload: (content: { text: string; entities: readonly ComposerEntity[] }) => clipboard.serialize(content),
    /** Pastes waiting for the paste module. */
    hasLatePaste: () => latePending > 0,
    /** Resolves when every late paste has been inserted (tests, the lab). */
    latePastes: () => lateQueue,
    pasteFiles: (files: readonly File[]) => {
      if (files.length === 0 || !options.onFiles) return false
      options.onFiles(files)
      return true
    },

    // Send, reply, edit
    send,
    setReply: (target: ReplyTarget | null) => reply.set(target),
    startEdit,
    cancelEdit,
    handleKeyDown,

    // Drafts
    /** Replace the content with a stored draft (switching chats), without saving it back. */
    setDraft: (draft: { text: string; entities?: readonly ComposerEntity[]; revision: number }) => {
      cancelSave()
      stash = null
      const next = createDoc({ text: draft.text, entities: draft.entities ?? [], revision: draft.revision })
      lastSaved = next.revision
      synced = next.revision
      batch(() => {
        editing.set(null)
        reply.set(null)
        error.set(null)
        dismissed.set(null)
        history.set(emptyHistory())
        lastOrigin = "model"
        doc.set(next)
      })
    },
    followStored,
    /** Save a pending draft now: `visibilitychange` to hidden, `pagehide`, switching chats. */
    flushDraft: saveNow,
    takeBack,
    /** Whether a draft change is waiting for its debounce. */
    hasPendingDraft: () => saveTimer !== null,
    dispose,
  }
}
