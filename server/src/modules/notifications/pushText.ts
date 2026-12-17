/**
 * Push text the apps show in the reader's language.
 *
 * Every key is the English format string itself. Pushes still carry the English text, and they add
 * the key and its arguments so the apps can swap in their translation:
 * - clear alerts use APNs `title-loc-key` / `loc-key`, which iOS and macOS resolve from the app bundle;
 * - encrypted content carries `titleLoc` / `bodyLoc`, which the iOS notification extension resolves.
 * An app without the key shows the English, because the key is the English.
 *
 * `bun run l10n extract` copies these values into the app catalogs, so keep them literal strings.
 */
export const PUSH_TEXT = {
  message: "Message",
  newMessage: "New message",
  openToRead: "Open Inline to read it.",
  openToSeeUpdate: "Open Inline to see the update.",
  someone: "Someone",
  urgentNudge: "🚨 Urgent nudge",
  nudge: "👋 Nudge",
  sticker: "🖼️ Sticker",
  album: "🖼️ Album",
  files: "📄 Files",
  photo: "🖼️ Photo",
  gif: "🎞️ GIF",
  video: "🎥 Video",
  document: "📄 Document",
  voiceMessage: "🎤 Voice message",
  voiceMessageWithDuration: "🎤 Voice message (%@)",
  reactedToQuote: 'Reacted %1$@ to "%2$@"',
  reactedToYourMessage: "Reacted %@ to your message",
  namedReactedToQuote: '%1$@ reacted %2$@ to "%3$@"',
  namedReactedToYourMessage: "%1$@ reacted %2$@ to your message",
  addedToSpace: '%1$@ added you to "%2$@" space',
  addedToSpaceBody: "Open the app, tap on the space name to start chatting.",
  invitedToInline: "%@ invited you to chat on Inline",
  invitedToInlineBody: "Open Inline to start chatting.",
  createdLinearIssue: "%@ created a Linear issue",
  willDo: "%@ will do",
  agentNeedsApproval: "%@ needs your approval",
  agentHasQuestion: "%@ has a question",
  agentIsWaiting: "%@ is waiting for you",
  agentReachedLimit: "%@ reached a usage limit",
  agentNeedsSetup: "%@ needs setup",
  agentStoppedWithError: "%@ stopped with an error",
  agentNeedsYou: "%@ needs you",
} as const

export type PushTextKey = (typeof PUSH_TEXT)[keyof typeof PUSH_TEXT]

/** A push string's localization: its English format and the arguments that fill it. */
export type PushLoc = { key: PushTextKey; args?: string[] }

/** English text plus how to localize it. */
export type PushString = { text: string; loc: PushLoc }

/** Fills `%@` and `%1$@` the way Foundation's String(format:) does. */
export const formatPushText = (format: string, args: readonly string[]): string => {
  let next = 0
  return format.replace(/%(?:(\d+)\$)?@/g, (_, position: string | undefined) => {
    const index = position ? Number(position) - 1 : next++
    return args[index] ?? ""
  })
}

export const pushString = (key: PushTextKey, ...args: string[]): PushString => ({
  text: formatPushText(key, args),
  loc: args.length ? { key, args } : { key },
})
