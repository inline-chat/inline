/** `@` mention suggestions and the mention add policy. */
export { MentionPeople, type MentionScope } from "./mention-people"
export {
  createMentionSuggestions,
  mentionLabel,
  recentSenders,
  RECENT_SENDER_WINDOW,
  type DirectPeer,
  type MentionCandidate,
  type MentionSource,
  type MentionSuggestion,
  type MentionSuggestions,
  type MentionSuggestionsOptions,
  type MentionTarget,
} from "./suggest"
export {
  AUTO_ADD_MESSAGE_LIMIT,
  canRemoveParticipants,
  mentionAddContext,
  mentionAddDecision,
  mentionedByEdit,
  mentionedIn,
  policyMessageCount,
  type MentionAddContext,
  type MentionAddDecision,
  type Mentioned,
} from "./add-policy"
