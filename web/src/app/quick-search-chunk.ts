/**
 * Quick Search's chunk: the palette and its wiring, loaded after the shell's
 * first paint (or on the first Mod+K). Nothing of it is needed to paint the
 * window: the command is registered by the session, and the palette is a
 * closed `<dialog>` until opened.
 */

export { QuickSearchPalette, wireQuickSearch } from "../features/quick-search"
/** This device's messages (`searchMessages`), and the server's messages (`searchAllMessages`) and people (`searchUsers`). */
export { createCoreAllMessagesSource, createCoreMessageSource, createCoreRemoteSource } from "../features/quick-search/core-sources"
export { wireSessionQuickSearch } from "./quick-search-session"

export type QuickSearchChunk = typeof import("./quick-search-chunk")
