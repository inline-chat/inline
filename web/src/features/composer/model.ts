/**
 * The composer view model: the composer package's controller plus what the
 * view around it needs (the autocomplete list, focus, the reply and edit
 * banners, error wording, the send key hint) and the DOM parts the view hands
 * its elements to. Framework-free. The caller creates it (one per chat) and
 * keeps it, because the chat pane drives it too: `setReply`, `startEdit`,
 * `setDraft` and `focus` are the pane's commands.
 *
 *     const model = createModel(() => createComposerModel({ send, saveDraft, safeUrl, ... })) // keyed on the chat
 *     <ComposerView model={model} placeholder="Message" />
 */

import {
  attachComposer,
  createComposerController,
  detectPlatform,
  isTouchFirst,
  writeSelection,
  type ComposerClassNames,
  type ComposerController,
  type ComposerOptions,
  type Platform,
  type SendKey,
} from "@inline/composer"
import type { MessageID } from "@inline/ids"
import { computed, effect, scoped, signal, type ReadSignal, type Signal } from "@inline/reactive"
import type { Part } from "@inline/ui"
import type { MessageRow } from "@inline/core-protocol"
import { eventKey } from "@inline/view"
import {
  createComposerAutocomplete,
  type ComposerAutocomplete,
  type SuggestFn,
} from "./autocomplete"
import type { ComposerAttachments } from "./attachments"
import { leadingCommand, type CommandHint } from "./command-hint"
import { appClipboard } from "./clipboard-key"
import { escapeLeavesComposer, isPlainEscape, pageKey, sendErrorText } from "./text"

/** What a banner shows about the message being replied to or edited. */
export type MessagePreview = {
  /** For a reply: "Reply to {senderName}". */
  senderName?: string
  /** One line of the message, already shortened (`messagePreview` in `@inline/chat-ui`). */
  text: string
  /** The message itself, for its picture (`ComposerViewProps.thumbnail`). */
  message?: MessageRow
}

export type ComposerBanner = {
  kind: "reply" | "edit"
  messageId: MessageID
  /** Null while the message is not available locally; the banner still shows and can be dismissed. */
  preview: MessagePreview | null
}

/** What the command in the field still takes, shown after it. */
export type ComposerHint = {
  /** The text it goes after. */
  readonly after: string
  readonly name: string
  /** The message was not sent for want of it. */
  readonly missing: boolean
}

export type ComposerModelOptions = Omit<ComposerOptions, "onAutocompleteKey" | "maySend" | "sendKey" | "platform"> & {
  /** The send key preference; a signal follows the setting live. Default `enter`. On a touch device Return is a new line whatever it says. */
  sendKey?: SendKey | ReadSignal<SendKey>
  /** Default: detected from the browser. */
  platform?: Platform
  /** Rows for the active `@`, `:` or `/` trigger. Called inside a computed; may read signals. */
  suggest?: SuggestFn
  /** What a slash command takes, by its name (lowercase) and the bot after `@`. Called inside a computed; may read signals. */
  commandHint?: (name: string, bot?: string) => CommandHint | undefined
  /** The reply or edit target's sender and text. Called inside a computed; may read signals. */
  describeMessage?: (messageId: MessageID) => MessagePreview | null
  /** Escape in an empty composer: move focus to the message list. */
  onEscapeEmpty?: () => void
  /** Page Up or Page Down with nothing to scroll in the field itself: move the message list. */
  onPageKey?: (direction: "up" | "down") => void
  /** Words for a rejected send's reason. Default `sendErrorText`. */
  errorText?: (reason: string, editing: boolean) => string
  /** "Send as Silent" for this composer (Mac compose menu); the host adds it to each send. */
  silent?: SilentToggle
  /** Voice messages: the microphone where Send is while the composer is empty. */
  voice?: VoiceControl
}

/** What the composer view needs of voice recording (`VoiceMessage` in `features/chat`). */
export type VoiceControl = {
  readonly supported: boolean
  readonly recorder: {
    readonly state: ReadSignal<"idle" | "starting" | "recording" | "stopping">
    readonly elapsed: ReadSignal<number>
    readonly level: ReadSignal<number>
  }
  readonly error: ReadSignal<string | null>
  start(): Promise<void>
  cancel(): void
  send(): Promise<boolean>
  /** Forget the last failure (the composer sent something else). */
  clearError(): void
}

/** Whether sends notify the recipients, as a toggle the send button's menu flips. */
export type SilentToggle = { readonly value: ReadSignal<boolean>; set(on: boolean): void }

export type SurfaceOptions = {
  /** Class names for lines, marks and atoms (StyleX output from the view). */
  classNames?: ComposerClassNames
  /** Initial `spellcheck`; the view keeps the attribute current afterwards. Default true. */
  spellcheck?: boolean
  /** The files above the editor: Escape takes the last one off. */
  attachments?: Pick<ComposerAttachments, "items" | "remove">
}

export type ComposerModel = {
  /** "Send as Silent", when the host offers it. */
  readonly silent?: SilentToggle
  /** Voice messages, when the host offers them and the browser records. */
  readonly voice?: VoiceControl
  /** The composer package's controller: document, commands, send, reply, edit, drafts. */
  readonly composer: ComposerController
  readonly autocomplete: ComposerAutocomplete
  readonly platform: Platform
  readonly sendKey: ReadSignal<SendKey>
  /** No text, also none an input method still holds: show the placeholder. */
  readonly empty: ReadSignal<boolean>
  readonly focused: ReadSignal<boolean>
  /** A suggested message in the placeholder's place, set by what draws it (`ComposerView`'s `suggestion`). */
  readonly suggested: Signal<string | undefined>
  /** What the command in the field still takes, while nothing is typed after it (Mac `ComposeCommandArgsHintView`). */
  readonly hint: ReadSignal<ComposerHint | null>
  readonly banner: ReadSignal<ComposerBanner | null>
  /** The rejected send's reason in words, or null. Cleared by the next edit. */
  readonly errorText: ReadSignal<string | null>
  /** The editable surface. */
  surface(options?: SurfaceOptions): Part
  /** The attached surface's element, for what sits beside its text (`popup.ts`). */
  surfaceElement(): HTMLElement | null
  /** Focus the editor without scrolling, with the caret where the model has it. Returns false before the surface is attached. */
  focus(): boolean
  /**
   * Focus the editor and paste `data` at its caret, exactly as a paste in it
   * (text, rich text, files). False when the editor cannot take focus (not
   * attached, or behind a modal dialog); nothing is pasted then.
   */
  paste(data: DataTransfer, options?: { plain?: boolean }): boolean
  /** Send (or save the edit). The composer clears only after the core accepts. */
  send(): void
  /** Clear the reply, or cancel the edit (restoring the stashed draft). */
  dismissBanner(): void
  dispose(): void
}

const isSignal = <T>(value: unknown): value is ReadSignal<T> =>
  typeof value === "object" && value !== null && "peek" in value && "get" in value

const sameBanner = (a: ComposerBanner | null, b: ComposerBanner | null) =>
  a === b ||
  (a !== null &&
    b !== null &&
    a.kind === b.kind &&
    a.messageId === b.messageId &&
    a.preview?.senderName === b.preview?.senderName &&
    a.preview?.text === b.preview?.text &&
    a.preview?.message?.media === b.preview?.message?.media)

export const createComposerModel = (options: ComposerModelOptions): ComposerModel => {
  const [model, disposeScope] = scoped(() => build(options))
  return {
    ...model,
    dispose: () => {
      model.dispose()
      disposeScope()
    },
  }
}

const build = (options: ComposerModelOptions): ComposerModel => {
  const {
    sendKey: sendKeyOption,
    platform: platformOption,
    suggest,
    commandHint,
    describeMessage,
    onEscapeEmpty,
    onPageKey,
    errorText: errorTextOption,
    silent,
    voice,
    ...rest
  } = options
  const platform = platformOption ?? detectPlatform()
  const sendKey: ReadSignal<SendKey> = isTouchFirst()
    ? signal<SendKey>("modEnter")
    : isSignal<SendKey>(sendKeyOption)
      ? sendKeyOption
      : signal<SendKey>(sendKeyOption ?? "enter")

  const focused = signal(false)
  const suggested = signal<string | undefined>(undefined)
  let surfaceElement: HTMLElement | null = null

  /** The command in the field when nothing follows it, and what it takes. */
  const bareCommand = (text: string) => {
    const command = leadingCommand(text)
    const hint = command?.argument === "" ? commandHint?.(command.name, command.bot) : undefined
    return command && hint ? { command, hint } : null
  }
  /** The document a send was refused for: any change to it takes the words away. */
  const refused = signal(-1)
  const maySend = () => {
    const { text, revision } = composer.doc.peek()
    if (options.hasAttachments?.peek() || !bareCommand(text)?.hint.required) return true
    refused.set(revision)
    return false
  }

  // The autocomplete is created after the controller it reads; the key hook reaches it lazily.
  let autocomplete: ComposerAutocomplete | null = null
  const composer = createComposerController({
    ...rest,
    // Rich paste between this app's tabs: payloads tagged with the browser's key.
    clipboard: rest.clipboard ?? appClipboard,
    sendKey,
    platform,
    maySend,
    onAutocompleteKey: (key) => autocomplete?.handleKey(key) ?? false,
  })
  autocomplete = createComposerAutocomplete({
    trigger: composer.autocomplete,
    focused,
    accept: (item) => composer.acceptAutocomplete(item),
    // Into a sent message it is only written: saving that is the person's own step.
    send: () => {
      if (!composer.editing.peek()) void composer.send()
    },
    ...(suggest ? { suggest } : {}),
  })
  const list = autocomplete

  const empty = computed(() => composer.doc.get().text.length === 0)

  const hint = computed<ComposerHint | null>(
    () => {
      const { text, selection, revision } = composer.doc.get()
      const bare = bareCommand(text)
      if (!bare) return null
      const missing = refused.get() === revision
      const caretAtEnd = selection.anchor === text.length && selection.focus === text.length
      if (!missing && !(bare.command.ended && caretAtEnd)) return null
      return { after: bare.command.before, name: bare.hint.name, missing }
    },
    { equals: (a, b) => a === b || (a !== null && b !== null && a.after === b.after && a.name === b.name && a.missing === b.missing) },
  )

  const banner = computed<ComposerBanner | null>(
    () => {
      const editing = composer.editing.get()
      const reply = composer.reply.get()
      const target = editing ? { kind: "edit" as const, messageId: editing.messageId } : reply ? { kind: "reply" as const, messageId: reply.messageId } : null
      if (!target) return null
      let preview: MessagePreview | null = null
      try {
        preview = describeMessage?.(target.messageId) ?? null
      } catch {
        preview = null
      }
      return { ...target, preview }
    },
    { equals: sameBanner },
  )

  const describeError = errorTextOption ?? sendErrorText
  const errorText = computed(() => {
    const reason = composer.error.get()
    return reason === null ? null : describeError(reason, composer.editing.get() !== null)
  })

  // -------------------------------------------------------------------------
  // DOM parts

  const surface = (surfaceOptions: SurfaceOptions = {}): Part => ({
    attach: (element) => {
      surfaceElement = element
      const detach = attachComposer(element, composer, {
        ...(surfaceOptions.classNames ? { classNames: surfaceOptions.classNames } : {}),
        spellcheck: surfaceOptions.spellcheck ?? true,
        eventKey,
      })
      element.setAttribute("aria-autocomplete", "list")
      element.setAttribute("aria-controls", list.listbox.id)

      // A press in the editor: the browser puts the caret where it landed.
      let pressed = false
      const onMouseDown = () => {
        pressed = true
      }
      const onFocus = () => {
        focused.set(true)
        const byPress = pressed
        pressed = false
        if (byPress) return
        // Focus given back by code (a menu, dialog or find closed). When the page's selection was
        // elsewhere meanwhile, the browser puts the caret at the start: put the model's back.
        queueMicrotask(() => {
          if (element.ownerDocument.activeElement === element) writeSelection(element, composer.doc.peek().selection)
        })
      }
      const onBlur = () => {
        focused.set(false)
        pressed = false
      }
      // Registered after the binding's own keydown, so it sees what the binding took.
      const onKeyDown = (event: KeyboardEvent) => {
        const page = pageKey(event)
        if (page && onPageKey && !composer.autocomplete.peek() && element.scrollHeight <= element.clientHeight) {
          event.preventDefault()
          onPageKey(page)
          return
        }
        if (!onEscapeEmpty) return
        if (!escapeLeavesComposer(event, { empty: composer.doc.peek().text.length === 0 })) return
        event.preventDefault()
        onEscapeEmpty()
      }
      // Escape takes the last attachment off, also under text. Between the files and a reply or edit
      // banner the one that came last goes first, as on the Mac (`KeyMonitor`: the newest handler wins).
      const files = surfaceOptions.attachments
      let hadFiles = false
      let hadBanner = false
      let filesFirst = false
      const stopOrder = effect(() => {
        const hasFiles = (files?.items.get().length ?? 0) > 0
        const hasBanner = composer.editing.get() !== null || composer.reply.get() !== null
        if (hasFiles && !hadFiles) filesFirst = true
        if (hasBanner && !hadBanner) filesFirst = false
        hadFiles = hasFiles
        hadBanner = hasBanner
      })
      // In the capture phase: before the binding's own keydown, which clears the banner.
      const onEscapeFiles = (event: KeyboardEvent) => {
        const last = files?.items.peek().at(-1)
        // An open suggestion goes before everything; files on their way out stay.
        if (!files || !last || !isPlainEscape(event) || composer.autocomplete.peek() || composer.sending.peek()) return
        if (hadBanner && !filesFirst) return
        event.preventDefault()
        event.stopImmediatePropagation()
        files.remove(last.id)
      }
      element.addEventListener("keydown", onEscapeFiles, { capture: true })
      element.addEventListener("mousedown", onMouseDown)
      element.addEventListener("focus", onFocus)
      element.addEventListener("blur", onBlur)
      element.addEventListener("keydown", onKeyDown)
      focused.set(element.ownerDocument.activeElement === element)

      const stopAria = effect(() => {
        const active = list.activeDescendant.get()
        if (active === null) element.removeAttribute("aria-activedescendant")
        else element.setAttribute("aria-activedescendant", active)
      })

      return () => {
        stopAria()
        stopOrder()
        element.removeEventListener("keydown", onEscapeFiles, { capture: true })
        element.removeEventListener("mousedown", onMouseDown)
        element.removeEventListener("focus", onFocus)
        element.removeEventListener("blur", onBlur)
        element.removeEventListener("keydown", onKeyDown)
        detach()
        if (surfaceElement === element) surfaceElement = null
        focused.set(false)
      }
    },
  })

  const focus = (): boolean => {
    const root = surfaceElement
    if (!root) return false
    if (root.ownerDocument.activeElement !== root) {
      root.focus({ preventScroll: true })
      // Programmatic focus puts the browser's caret at the start; put the model's back.
      writeSelection(root, composer.doc.peek().selection)
    }
    return true
  }

  const paste = (data: DataTransfer, pasteOptions: { plain?: boolean } = {}): boolean => {
    const root = surfaceElement
    if (!root || !focus() || root.ownerDocument.activeElement !== root) return false
    // The binding's own paste listener does the rest. The data is set on the event because not every
    // supported browser takes it in the `ClipboardEvent` constructor.
    const event = new Event("paste", { cancelable: true })
    const clipboardData = pasteOptions.plain
      ? { files: data.files, getData: (type: string) => (type === "text/plain" ? data.getData(type) : "") }
      : data
    Object.defineProperty(event, "clipboardData", { value: clipboardData })
    root.dispatchEvent(event)
    return true
  }

  return {
    ...(silent ? { silent } : {}),
    ...(voice ? { voice } : {}),
    composer,
    autocomplete: list,
    platform,
    sendKey,
    empty,
    focused,
    suggested,
    hint,
    banner,
    errorText,
    surface,
    surfaceElement: () => surfaceElement,
    focus,
    paste,
    send: () => {
      void composer.send()
    },
    dismissBanner: () => {
      if (composer.editing.peek()) composer.cancelEdit()
      else composer.setReply(null)
    },
    dispose: () => {
      list.dispose()
      composer.dispose()
    },
  }
}
