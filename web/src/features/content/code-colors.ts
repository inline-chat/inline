/**
 * The parts of one code block with their colors. The lexer is a chunk of its
 * own, loaded with the first code that has colors: until it is here the code
 * is plain. Then a normal block has them in its first frame, and a long one
 * gets the rest while the page is idle, a piece at a time.
 */

import { codeLanguage, type CodeLanguage, type CodePart, isColorable } from "@inline/chat-ui"
import type { ReadPart } from "@inline/chat-ui/code"
import { signal } from "@inline/reactive"
import { idleSchedule } from "../emoji/support"

type Lexer = typeof import("@inline/chat-ui/code")
let lexer: Lexer | undefined
let loading: Promise<void> | undefined

/** Resolves too when it cannot be loaded: the code stays plain, and the next block tries again. */
export const loadLexer = (): Promise<void> =>
  (loading ??= import("@inline/chat-ui/code").then(
    (module) => {
      lexer = module
    },
    () => {
      loading = undefined
    },
  ))

/** Characters read in one go: a millisecond or two. */
const PIECE = 8_000
/** How long to leave code alone that the user is selecting. */
const SELECTION_PAUSE_MS = 500

/**
 * Long code that was colored and is no longer shown: when its chat or row
 * comes back it has all its colors in the first frame, as on the Mac
 * (`CodeTokenCache`), and is not seen filling in again. Oldest first.
 */
const recent = new Map<string, readonly ReadPart[]>()
/** Characters kept, over all of them. */
const RECENT_LENGTH = 400_000
let recentLength = 0

const forget = (key: string): void => {
  if (recent.delete(key)) recentLength -= key.length
}
const remember = (key: string, parts: readonly ReadPart[]): void => {
  forget(key)
  recent.set(key, parts)
  recentLength += key.length
  for (const oldest of recent.keys()) {
    if (recentLength <= RECENT_LENGTH) break
    forget(oldest)
  }
}

const plain = (code: string): CodePart => ({ key: "0", start: 0, text: code, spans: [] })

export class CodeColors {
  readonly #revision = signal(0)
  #parts: readonly ReadPart[] = []
  #language: CodeLanguage | undefined
  #element: HTMLElement | undefined
  /** Set once long code has all its colors: what it is kept by. */
  #done: string | undefined
  #scheduled = false
  #disposed = false

  readonly attach = (element: HTMLElement): void => {
    this.#element = element
  }

  /** The code's parts, which together are always all of it. Tracked: again when there are more colors. */
  read(code: string, languageName: string | undefined): readonly CodePart[] {
    this.#revision.get()
    const language = codeLanguage(languageName)
    if (language === undefined || !isColorable(code)) {
      this.#parts = []
      this.#done = undefined
      return [plain(code)]
    }
    if (language !== this.#language) this.#parts = []
    this.#language = language
    if (!lexer) {
      void loadLexer().then(() => lexer && this.#more())
      return [plain(code)]
    }
    const key = code.length > PIECE ? `${language} ${code}` : undefined
    if (key !== undefined && this.#parts.length === 0) this.#parts = recent.get(key) ?? []
    const { parts, complete } = lexer.readCode(code, language, this.#parts, PIECE)
    this.#parts = parts
    this.#done = complete ? key : undefined
    if (!complete) this.#schedule()
    return parts
  }

  #schedule(): void {
    if (this.#scheduled) return
    this.#scheduled = true
    idleSchedule(() => {
      this.#scheduled = false
      this.#more()
      return false
    })
  }

  #more(): void {
    if (this.#disposed) return
    // Text that is drawn again falls out of the selection.
    if (this.#isSelected()) setTimeout(() => this.#more(), SELECTION_PAUSE_MS)
    else this.#revision.set(this.#revision.peek() + 1)
  }

  #isSelected(): boolean {
    const selection = this.#element?.ownerDocument.getSelection()
    return selection?.isCollapsed === false && selection.getRangeAt(0).intersectsNode(this.#element!)
  }

  dispose(): void {
    this.#disposed = true
    // Now, not at each update: an answer that streams would leave one behind for each.
    if (this.#done !== undefined) remember(this.#done, this.#parts)
  }
}
