/**
 * @inline/chat-ui: message content rendering. Framework-free core; the Solid
 * view is in `@inline/chat-ui/solid`. Never reads a store or the network, so
 * public pages can render with it too.
 */

export * from "./text"
export * from "./links"
export * from "./direction"
export * from "./format/message-preview"
export * from "./format/time"
export * from "./format/user"
export * from "./media"
export * from "./blocks"
export * from "./code/languages"
export type { CodePart, CodeSpan, CodeTone } from "./code"
export * from "./attachments"
export * from "./service"
export * from "./local-time"
