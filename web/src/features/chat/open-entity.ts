/**
 * The mentions and thread links a click in a message opens (Mac
 * `handleTextEntityClick`): a person (their profile) and a thread by ID. A
 * username, a group and a thread named only by its title stay styled text:
 * the device cannot tell where they lead.
 */

import type { MentionTarget, ThreadTarget } from "@inline/chat-ui"

export const opensEntity = (target: MentionTarget | ThreadTarget): boolean => target.kind === "user" || target.kind === "chat"
