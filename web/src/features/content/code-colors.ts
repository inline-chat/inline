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

const plain = (code: string): CodePart => ({ key: "0", start: 0, text: code, spans: [] })

export class CodeColors {
  readonly #revision = signal(0)
  #parts: readonly ReadPart[] = []
  #language: CodeLanguage | undefined
  #element: HTMLElement | undefined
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
      return [plain(code)]
    }
    if (language !== this.#language) this.#parts = []
    this.#language = language
    if (!lexer) {
      void loadLexer().then(() => lexer && this.#more())
      return [plain(code)]
    }
    const { parts, complete } = lexer.readCode(code, language, this.#parts, PIECE)
    this.#parts = parts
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
  }
}
