export type BotApiSuccess<T> = {
  ok: true
  result: T
}

export type BotApiError = {
  ok: false
  error?: string
  error_code: number
  description: string
  parameters?: { retry_after?: number }
}

export type BotApiEnvelope<T> = BotApiSuccess<T> | BotApiError

export const BOT_ID_MAX = 4_503_599_627_370_495

export type BotInputId = number | string

export type BotUpdateKey =
  | "message"
  | "edited_message"
  | "message_reaction"
  | "message_action"
  | "bot_participation"

export type BotDefaultUpdateKey = Exclude<BotUpdateKey, "message_reaction">
export const BOT_DEFAULT_UPDATE_KEYS = [
  "message",
  "edited_message",
  "message_action",
  "bot_participation",
] as const satisfies ReadonlyArray<BotDefaultUpdateKey>
export type BotMessageTrigger = "all" | "mentions"
export type BotActivationReason =
  | "direct"
  | "all"
  | "mention"
  | "reply"
  | "command"
  | "action"

export type BotMessageEntityType =
  | "mention"
  | "text_mention"
  | "url"
  | "text_link"
  | "email"
  | "bold"
  | "italic"
  | "underline"
  | "strikethrough"
  | "highlight"
  | "math"
  | "blockquote"
  | "code"
  | "pre"
  | "phone_number"
  | "thread"
  | "thread_title"
  | "bot_command"
  | "group_mention"

export type BotTargetInput = {
  chat_id?: BotInputId
  user_id?: BotInputId
  // Deprecated compatibility for production bot clients; prefer `chat_id`.
  // Remove after confirming no production use in the previous month.
  peer_thread_id?: BotInputId
  // Deprecated compatibility for production bot clients; prefer `user_id`.
  // Remove after confirming no production use in the previous month.
  peer_user_id?: BotInputId
}

export type BotUser = {
  id: number
  is_bot: boolean
  username?: string
  first_name?: string
  last_name?: string
  /** Bots only: the person this bot acts for. */
  owner_id?: number
}

export type BotChatType = "user" | "thread"

export type BotPeerId =
  | { user_id: number; chat_id?: never }
  | { user_id?: never; chat_id: number }

/** @deprecated Use `BotMessage.peer_id`. */
export type BotPeer = {
  user_id?: number
  thread_id?: number
}

export type BotMessageEntityOutput = {
  type: BotMessageEntityType | "unknown"
  offset: number
  length: number
  user?: BotUser
  /** Agent selected beneath the mentioned bot user. */
  agent_id?: number
  url?: string
  language?: string
  chat_id?: number
  space_id?: number
  title?: string
  group_id?: number
}

export type BotRichText =
  | string
  | BotRichText[]
  | {
      type: "bold" | "italic" | "underline" | "strikethrough" | "highlight" | "code"
      text: BotRichText
    }
  | { type: "url"; text: BotRichText; url: string }
  | { type: "math"; text: BotRichText; latex: string }
  | {
      type: "email_address"
      text: BotRichText
      email_address: string
    }
  | {
      type: "phone_number"
      text: BotRichText
      phone_number: string
    }
  | {
      type: "mention"
      text: BotRichText
      username: string
    }
  | {
      type: "text_mention"
      text: BotRichText
      user: BotUser
    }
  | {
      type: "bot_command"
      text: BotRichText
      bot_command: string
    }
  | {
      type: "chat_link"
      text: BotRichText
      chat_id: number
    }
  | {
      type: "thread_title"
      text: BotRichText
      title: string
      space_id?: number
    }
  | {
      type: "group_mention"
      text: BotRichText
      group_id: number
    }

export type BotRichBlock =
  | { type: "paragraph"; text: BotRichText; is_rtl?: true }
  | { type: "math"; latex: string }
  | {
      type: "heading"
      text: BotRichText
      size: number
      is_rtl?: true
    }
  | {
      type: "pre"
      text: BotRichText
      language?: string
    }
  | { type: "footer"; text: BotRichText; is_rtl?: true }
  | { type: "divider" }
  | {
      type: "list"
      items: Array<{
        label: string
        blocks: BotRichBlock[]
        has_checkbox?: true
        is_checked?: true
        value?: number
      }>
      is_rtl?: true
    }
  | {
      type: "blockquote"
      blocks: BotRichBlock[]
      is_rtl?: true
    }
  | { type: "collage"; blocks: BotRichBlock[] }
  | {
      type: "details"
      summary: BotRichText
      blocks: BotRichBlock[]
      is_open?: true
      kind?: "progress"
      status?: BotBlockStatus
      /** Trailing secondary text on the summary row, such as "48s". */
      meta?: BotRichText
      /** Unix seconds. While kind is "progress", clients count up from it in place of meta. */
      started_at?: number
      is_rtl?: true
    }
  | {
      type: "diff"
      path: BotRichText
      /** Unified diff lines; absent for binary or omitted content. */
      diff?: BotRichText
      change?: "added" | "modified" | "deleted" | "renamed"
      previous_path?: BotRichText
      additions?: number
      deletions?: number
      language?: string
      is_truncated?: true
    }
  | {
      type: "fields"
      fields: Array<{ label: BotRichText; value: BotRichText; is_monospace?: true }>
      is_rtl?: true
    }
  | {
      type: "steps"
      steps: Array<{ text: BotRichText; status?: BotBlockStatus; detail?: BotRichText }>
      is_rtl?: true
    }
  | {
      type: "callout"
      kind?: "info" | "success" | "warning" | "error"
      title?: BotRichText
      blocks: BotRichBlock[]
      is_rtl?: true
    }
  | {
      type: "meter"
      label: BotRichText
      value: number
      max: number
      meta?: BotRichText
      tone?: "warning" | "critical"
    }
  | {
      type: "form"
      form_id: string
      title?: BotRichText
      fields: BotFormField[]
      submit_label?: string
      required_grant?: BotGrantRequirement
      is_closed?: true
      is_rtl?: true
    }
  | {
      type: "table"
      cells: Array<
        Array<{
          text: BotRichText
          align: "left" | "center" | "right"
          is_header?: true
        }>
      >
      is_bordered?: true
      is_rtl?: true
    }
  | {
      type: "photo"
      alt?: BotRichText
      file?: BotFile
      width?: number
      height?: number
    }
  | ({ type: "widget" } & BotWidget)
  | {
      /** A plan the agent wants approved before it acts. */
      type: "plan_proposal"
      title?: BotRichText
      /** The plan body: headings, lists, code. */
      blocks: BotRichBlock[]
      state?: BotDecisionState
      /** IDs from the message's `actions` drawn as this block's buttons, in order. */
      action_ids?: string[]
      decided_by_user_id?: number
      is_rtl?: true
    }
  | {
      /** A request to run a command, change files, use a tool or widen permissions. */
      type: "approval"
      subject?: BotApprovalSubject
      title: BotRichText
      /** Rendered LTR and monospaced. */
      command?: BotRichText
      cwd?: BotRichText
      reason?: BotRichText
      /** Diffs or fields describing what is being approved. */
      blocks: BotRichBlock[]
      state?: BotDecisionState
      /** IDs from the message's `actions` drawn as this block's buttons, in order. */
      action_ids?: string[]
      decided_by_user_id?: number
      is_rtl?: true
    }
  | {
      /** Code review notes with an overall verdict. */
      type: "review"
      title?: BotRichText
      verdict?: BotReviewVerdict
      summary?: BotRichText
      findings: BotReviewFinding[]
      is_rtl?: true
    }
  | {
      /** Work the agent proposes to run separately, as a new thread. */
      type: "task_suggestion"
      title: BotRichText
      brief?: BotRichText
      state?: BotDecisionState
      /** The thread the task started in, once accepted. */
      started_peer_id?: BotPeerId
      /** Unix seconds after which the suggestion reads as expired. */
      expires_at?: number
      /** IDs from the message's `actions` drawn as this block's buttons, in order. */
      action_ids?: string[]
      is_rtl?: true
    }
  | {
      /** The agent's end-of-turn recap and the one decision it waits on. */
      type: "next_step"
      recap: BotRichText
      question?: BotRichText
      /** IDs from the message's `actions` drawn as this block's buttons, in order. */
      action_ids?: string[]
      /** The agent is stopped until someone answers. */
      is_blocking?: true
      is_rtl?: true
    }
  | {
      /** Chips that put a prompt in the viewer's composer. */
      type: "prompt_suggestions"
      prompts: BotPromptSuggestion[]
      is_rtl?: true
    }
  | {
      /** A card for another thread, made from a thread link on a line of its own. */
      type: "embed"
      /** The link as sent, usually the thread title; the fallback text. */
      text: BotRichText
      chat_id: number
      is_rtl?: true
    }

/**
 * Sandboxed HTML rendered inside the message, with no network access. Bots only;
 * at most one per message. Bots send one as `<iframe title="…" id="…" height="…">`
 * in Markdown text; received messages carry it as this block.
 */
export type BotWidget = {
  /** Stable across edits; per-viewer state is kept by it. Defaults to "widget". */
  widget_id?: string
  /** Header, notification and fallback text. */
  title: BotRichText
  /** An HTML fragment or full document, at most 256 KiB. */
  html: string
  /** Measured content height in CSS px at 640 px wide; reserves first-frame space. */
  height?: number
  /** Referenced from the HTML as "media/0", "media/1", ... in this order. */
  images?: Array<{ file?: BotFile; width?: number; height?: number }>
  /** Who may trigger `inline.action()`. Defaults to anyone who can see the message. */
  required_grant?: BotGrantRequirement
}

export type BotBlockStatus = "pending" | "running" | "waiting" | "done" | "failed" | "cancelled"

/** Where an agent's request to a person stands; the sender edits the message as it changes. */
export type BotDecisionState = "pending" | "accepted" | "declined" | "expired" | "superseded"

export type BotApprovalSubject = "command" | "file_change" | "tool" | "permissions" | "network"

export type BotReviewVerdict = "correct" | "incorrect" | "needs_attention"

export type BotReviewFinding = {
  title: BotRichText
  /** Explanation or failure scenario. */
  body?: BotRichText
  priority?: "p0" | "p1" | "p2" | "p3"
  /** Rendered LTR and monospaced. */
  path?: BotRichText
  start_line?: number
  end_line?: number
  /** Lowercase slug such as "correctness"; at most 40 characters. */
  category?: string
  confidence?: "confirmed" | "plausible"
  outcome?: "fixed" | "skipped" | "no_change_needed"
  /** Message action run from the finding, such as "Fix". */
  action_id?: string
}

export type BotPromptSuggestion = {
  label: BotRichText
  /** Composer text when it differs from the label; at most 4,000 characters. */
  text?: string
}

/** What a viewer needs on the sending bot; the bot's owner always qualifies. */
export type BotGrantRequirement = "access" | "invoke" | "steer" | "approve" | "configure" | "owner"

export type BotFormField = {
  field_id: string
  /** Short chip naming the question, such as "Auth method". */
  header?: BotRichText
  label: BotRichText
  description?: BotRichText
  is_required?: true
} & (
  | {
      type: "select"
      options: Array<{
        option_id: string
        label: BotRichText
        description?: BotRichText
        /** Shown monospaced beside the options while this one is focused. */
        preview?: BotRichText
        /** The sender's recommended answer. */
        is_recommended?: true
      }>
      is_multiple?: true
      default_option_ids?: string[]
      allow_other?: true
    }
  | {
      type: "text"
      kind?: "single_line" | "multiline" | "secret"
      placeholder?: string
      default_value?: string
      max_length?: number
    }
  | { type: "toggle"; default_value?: boolean }
  | {
      type: "number"
      default_value?: number
      min?: number
      max?: number
      step?: number
      is_integer?: true
    }
)

export type BotRichMessage = {
  blocks: BotRichBlock[]
}

export type BotChatLastMessage = {
  message_id: number
  from_id: number
  from: BotUser
  date: number
  text?: string
  entities?: BotMessageEntityOutput[]
  rich_message?: BotRichMessage
}

export type BotAgentThreadConfiguration = {
  project_id?: string
  model_id?: string
  reasoning_effort_id?: string
}

export type BotAgentThreadContext = {
  bot_user_id: number
  agent_id?: number
  configuration?: BotAgentThreadConfiguration
}

export type BotChat = {
  chat_id: number
  type: BotChatType
  title?: string
  space_id?: number
  is_public?: boolean
  parent_chat_id?: number
  /** Human-facing thread number scoped to its space or home. */
  number?: number
  /** Parent anchor encoded once; its chat omits parent_message and it has no reply_to_message. */
  parent_message?: BotMessageReference
  participants?: { count: number }
  last_message_id?: number
  last_message?: BotChatLastMessage
  emoji?: string
  /** Visible selected Agent preset. It never contains provider session state. */
  agent_context?: BotAgentThreadContext
}

export type BotEventChat = BotChat

export type BotFile = {
  file_id: string
  file_name?: string
  mime_type?: string
  file_size?: number
  width?: number
  height?: number
  duration?: number
  download_url?: string
  download_url_expires_at?: number
}

export type BotMedia =
  | { type: "photo"; file: BotFile }
  | {
      type: "video"
      file: BotFile
      thumbnail?: BotFile
      is_animated?: boolean
      has_audio?: boolean
    }
  | { type: "document"; file: BotFile; thumbnail?: BotFile }
  | { type: "voice"; file: BotFile; waveform_base64?: string }
  | { type: "nudge" }

export type BotMessageActionOptions = {
  /** Secondary line under the label, like a menu item subtitle. Up to 160 characters. */
  subtitle?: string
  style?: "primary" | "destructive"
  /** Ask before running the action. */
  confirm?: { title: string; text?: string; confirm_text?: string }
  /** Grant on this bot the viewer needs; the server rejects callbacks without it. */
  required_grant?: BotGrantRequirement
}

export type BotMessageAction = BotMessageActionOptions & (
  | {
      action_id: string
      text: string
      type: "open_url"
      /** Web URL or app link such as codex://threads/<id>, opened client-side. */
      url: string
    }
  | {
      action_id: string
      text: string
      type: "open_link"
      /** Inline chat or DM to open; never broadens access. */
      chat_id?: number
      user_id?: number
      message_id?: number
    }
  | {
      action_id: string
      text: string
      type: "callback"
      callback_data: string
      callback_data_base64?: never
    }
  | {
      action_id: string
      text: string
      type: "callback"
      callback_data?: never
      callback_data_base64: string
    }
  | {
      action_id: string
      text: string
      type: "callback"
      callback_data?: never
      callback_data_base64?: never
    }
  | {
      action_id: string
      text: string
      type: "copy_text"
      copy_text: string
    }
  | {
      action_id: string
      text: string
      /** Puts text in the viewer's composer, client-side; the bot is not notified. */
      type: "compose"
      /** At most 4,000 characters. */
      compose_text: string
    }
)

/** Secret fields always arrive redacted over the Bot API; use the realtime protocol to receive them. */
export type BotFormValue =
  | { field_id: string; text: string }
  | { field_id: string; option_ids: string[]; other_text?: string }
  | { field_id: string; toggle: boolean }
  | { field_id: string; number: number }
  | { field_id: string; redacted: true }
  | { field_id: string }

export type BotFormSubmission = { values: BotFormValue[] }

export type BotReaction = { emoji: string }
export type BotMessageReaction = BotReaction & {
  count: number
  chosen: boolean
}

export type BotAttachment = {
  type: "url_preview"
  url: string
  title?: string
  description?: string
  image?: BotFile
}

export type BotMessage = {
  message_id: number
  peer_id: BotPeerId
  chat?: BotChat
  /** @deprecated Use `peer_id.chat_id` for a thread peer. */
  chat_id?: number
  /** @deprecated Use `peer_id`. */
  peer?: BotPeer
  from_id: number
  from: BotUser
  date: number
  edit_date?: number
  text?: string
  entities?: BotMessageEntityOutput[]
  rich_message?: BotRichMessage
  media?: BotMedia
  attachments?: BotAttachment[]
  actions?: BotMessageAction[][]
  reactions?: BotMessageReaction[]
  reply_to_message?: BotMessageReference
}

type BotMessageReference = Omit<
  BotMessage,
  "chat" | "reply_to_message"
>

export type BotEventMessage = Omit<BotMessage, "chat"> & {
  chat: BotEventChat
}

export type BotParticipationChange = {
  chat: BotEventChat
  actor?: BotUser
  date: number
  status: "added" | "removed"
}

export type BotSpaceMember = {
  id: number
  space_id: number
  user_id: number
  role?: "owner" | "admin" | "member"
  date: number
  can_access_public_chats: boolean
}

export type BotChatParticipant = {
  user: BotUser
  member?: BotSpaceMember
}

export type BotAgent = {
  id: number
  bot_user_id: number
  name: string
  handle?: string
  emoji?: string
  description?: string
  skill_key?: string
  instructions?: string
}

export type CreateAgentParams = Omit<BotAgent, "id" | "bot_user_id">
export type GetAgentParams = { agent_id: BotInputId }
export type UpdateAgentParams = Partial<CreateAgentParams> & { agent_id: BotInputId }
export type DeleteAgentParams = { agent_id: BotInputId }
export type CreateAgentResult = { agent: BotAgent }
export type GetAgentResult = { bot: BotUser; agent: BotAgent }
export type GetMyAgentsResult = { agents: BotAgent[] }
export type UpdateAgentResult = { agent: BotAgent }
export type DeleteAgentResult = { agent_id: number }

type BotUpdateBase = {
  update_id: number
  activation_reason?: BotActivationReason
  /** Full specialization selected for this directed activation. */
  activated_agent?: BotAgent
}

export type BotUpdate = BotUpdateBase &
  (
    | { message: BotEventMessage }
    | { edited_message: BotEventMessage }
    | {
        message_reaction: {
          chat: BotEventChat
          message_id: number
          actor: BotUser
          date: number
          old_reaction: BotReaction[]
          new_reaction: BotReaction[]
        }
      }
    | {
        message_action: {
          interaction_id: number
          chat: BotEventChat
          message_id: number
          actor: BotUser
          date: number
          action: { action_id: string } &
            (
              | { callback_data: string; callback_data_base64?: never }
              | { callback_data?: never; callback_data_base64: string }
              | { callback_data?: never; callback_data_base64?: never }
            )
          /** Present when a form block was submitted; `action.action_id` is its form ID. */
          form?: BotFormSubmission
          /**
           * Present for `inline.action(name, payload)` from a widget; `action.action_id` is its
           * widget ID. The viewer's client supplies both fields: treat them as untrusted input.
           */
          widget_call?: { name: string; payload?: unknown }
        }
      }
    | { bot_participation: BotParticipationChange }
  )

export type WebhookInfo = {
  url: string
  pending_update_count: number
  allowed_updates: BotUpdateKey[]
  message_trigger: BotMessageTrigger
  last_error_date?: number
  last_error_message?: string
  dropped_update_count: number
}

export type BotCommand = {
  command: string
  description: string
  sort_order?: number
  /** Argument placeholder: `<instruction>` is required, `[name]` is optional. Omit for no arguments. */
  args_hint?: string
}

export type BotSkill = {
  /** Stable key passed back in `activated_agent.skill_key`. */
  key: string
  /** Human-facing skill name shown when creating an Agent. */
  name: string
  description?: string
  sort_order?: number
}

export type GetMeResult = { user: BotUser }
export type BotSpace = {
  id: number
  name: string
  is_public?: boolean
  handle?: string
}
export type GetSpaceResult = {
  space: BotSpace
  membership: BotSpaceMember
  settings: { grid_enabled: boolean }
}
export type GetChatResult = { chat: BotChat }
export type GetChatHistoryResult = { messages: BotMessage[] }
export type GetMessagesResult = { messages: BotMessage[] }
export type SearchMessagesResult = { messages: BotMessage[] }
export type CreateThreadResult = { chat: BotChat }
export type CreateReplyThreadResult = { chat: BotChat }
export type SendMessageResult = {
  message: BotMessage
  /** With `add_mentioned_users`: mentioned users added to the thread. */
  added_user_ids?: number[]
  /** With `add_mentioned_users`: mentioned users who can't see the chat and couldn't be added. */
  unadded_user_ids?: number[]
}
export type ForwardMessageResult = { message: BotMessage }
export type ForwardMessagesResult = { message_ids: number[] }
export type GetChatParticipantResult = { participant: BotChatParticipant }
export type GetChatParticipantCountResult = { count: number }
export type BotContactRelation =
  | "shared_chat"
  | "shared_space"
  | "managed"
  | "owner"
  | "can_use"
  | "uses_your_bot"
export type BotAgentOperation = "invoke" | "steer" | "approve" | "configure"
export type BotContact = {
  user: BotUser
  /** Why this user is a contact, for the bot or the person it acts for. */
  relations: BotContactRelation[]
  /** True when every relation comes through the bot's owner, not the bot itself. */
  via_owner: boolean
  /** Unix seconds of the latest shared-chat activity, when known. */
  last_interaction_date?: number
  /** Bot contacts: what the calling bot may do with this bot. */
  bot_operations?: BotAgentOperation[]
  /** Bot contacts: this bot is managed by the calling bot's owner. */
  manages_bot?: boolean
}
export type GetContactsResult = { contacts: BotContact[] }
export type GetMyCommandsResult = { commands: BotCommand[] }
export type GetMySkillsResult = { skills: BotSkill[] }
export type EditMessageTextResult = { message: BotMessage }
export type EditMessageActionsResult = { message: BotMessage }
export type EmptyResult = Record<string, never>

export type GetUpdatesResult = BotUpdate[]
export type SetWebhookResult = true
export type DeleteWebhookResult = true
export type GetWebhookInfoResult = WebhookInfo

export type SendMessageParams = BotTargetInput & {
  /**
   * Inline Markdown when `parse_markdown` is on. Bots can embed one widget as an Agent
   * Flavored Markdown preview: `<iframe title="…">HTML</iframe>` on its own lines.
   */
  text?: string
  reply_to_message_id?: BotInputId
  /** Parse Inline's supported Markdown surface. Defaults to true; false preserves literal syntax. */
  parse_markdown?: boolean
  media?:
    | { type: "photo" | "video" | "document" | "voice"; file_id: string }
    | { type: "nudge" }
  actions?: BotMessageAction[][]
  /** Quiet status, such as progress: no notification and no unread badge. */
  silent?: boolean
  /** Trusted cross-thread provenance for explicit same-bot Agent handoffs. */
  source_chat_id?: BotInputId
  /** Add people mentioned with an `inline://user` link who can't see this private thread yet, when the bot may add them. A plain `@name` adds nobody. */
  add_mentioned_users?: boolean
  // Deprecated compatibility for production bot clients; prefer `parse_markdown`.
  // Remove after confirming no production use in the previous month.
  parseMarkdown?: boolean
}

export type EditMessageTextParams = BotTargetInput & {
  message_id: BotInputId
  /** Replaces the text and blocks. Keep a widget's `id` to keep viewers' widget state. */
  text: string
  /** Parse Inline's supported Markdown surface. Defaults to true; false preserves literal syntax. */
  parse_markdown?: boolean
  actions?: BotMessageAction[][]
  // Deprecated compatibility for production bot clients; prefer `parse_markdown`.
  // Remove after confirming no production use in the previous month.
  parseMarkdown?: boolean
}

export type EditMessageActionsParams = BotTargetInput & {
  message_id: BotInputId
  /** Replaces all actions. An empty array clears them. */
  actions: BotMessageAction[][]
}

export type DeleteMessageParams = BotTargetInput & {
  message_id: BotInputId
}

export type DeleteMessagesParams = BotTargetInput & {
  message_ids: BotInputId[]
}

export type ForwardMessageParams = {
  chat_id: BotInputId
  from_chat_id: BotInputId
  message_id: BotInputId
  /** Send as a new message without a forward header (like Telegram's copyMessage). */
  copy?: boolean
}

export type ForwardMessagesParams = {
  chat_id: BotInputId
  from_chat_id: BotInputId
  message_ids: BotInputId[]
  /** Send as new messages without a forward header (like Telegram's copyMessages). */
  copy?: boolean
}

export type PinMessageParams = {
  chat_id: BotInputId
  message_id: BotInputId
}

export type UnpinMessageParams = PinMessageParams

export type GetChatParticipantParams = {
  chat_id: BotInputId
  user_id: BotInputId
}

export type GetChatParticipantCountParams = {
  chat_id: BotInputId
}

export type GetContactsParams = {
  /** Matches names and usernames; a leading @ is ignored. */
  query?: string
  kind?: "all" | "people" | "bots"
  /** 1 to 50. Defaults to 20. */
  limit?: number
}

export type AddThreadParticipantParams = {
  chat_id: BotInputId
  user_id: BotInputId
}

export type RemoveThreadParticipantParams = AddThreadParticipantParams

export type SetThreadTitleParams = {
  chat_id: BotInputId
  title?: string
  /** Empty string removes the emoji. */
  emoji?: string
}

export type SendReactionParams = BotTargetInput & {
  message_id: BotInputId
  emoji: string
}

export type DeleteReactionParams = SendReactionParams

export type AnswerMessageActionParams = {
  interaction_id: BotInputId
  /** A short toast for the person who pressed. Send `text` or `url`, not both. */
  text?: string
  /** Opened for the person who pressed, on the device they pressed on. */
  url?: string
  /** The URL carries a credential, such as a one-time login. */
  url_sensitive?: boolean
}

export type BotChatAction =
  | "typing"
  | "upload_photo"
  | "upload_video"
  | "upload_document"
  | "record_voice"
  | "cancel"

export type SendChatActionParams = BotTargetInput & { action: BotChatAction }

export type GetFileParams = {
  file_id: string
  /** Chat of the message that contains the file. Preferred: pass with `message_id`. */
  chat_id?: BotInputId
  /** Message that contains the file. Pass with `chat_id`. */
  message_id?: BotInputId
}
export type GetFileResult = { file: BotFile }
export type UploadFileParams = {
  type: "photo" | "video" | "document" | "voice"
  file: Blob
  file_name?: string
  thumbnail?: Blob
  thumbnail_file_name?: string
  width?: number
  height?: number
  duration?: number
  is_animated?: boolean
  has_audio?: boolean
  waveform_base64?: string
}
export type UploadFileResult = { file: BotFile }

export type GetUpdatesParams = {
  offset?: BotInputId
  limit?: number
  timeout?: number
  message_trigger?: BotMessageTrigger
  allowed_updates?: BotUpdateKey[]
}

export type SetWebhookParams = {
  url: string
  secret_token?: string
  message_trigger?: BotMessageTrigger
  allowed_updates?: BotUpdateKey[]
  drop_pending_updates?: boolean
}

export type DeleteWebhookParams = { drop_pending_updates?: boolean }

export type GetChatParams = BotTargetInput

export type GetSpaceParams = { space_id: BotInputId }

export type GetChatHistoryParams = BotTargetInput & {
  limit?: number
  offset_message_id?: BotInputId
}

export type GetMessagesParams = BotTargetInput & {
  message_ids: BotInputId[]
}

export type BotSearchFilter =
  | "photo"
  | "video"
  | "photo_video"
  | "document"
  | "link"
  | "voice"

export type SearchMessagesParams = BotTargetInput & {
  query: string
  filter?: BotSearchFilter
  offset_message_id?: BotInputId
  limit?: number
}

export type CreateThreadParams = {
  title?: string
  emoji?: string
  space_id?: BotInputId
  is_public?: boolean
  participants?: BotInputId[]
}

export type CreateReplyThreadParams = {
  chat_id: BotInputId
  message_id: BotInputId
  title?: string
  emoji?: string
  participants?: BotInputId[]
}

export type SetMyCommandsParams = {
  commands: BotCommand[]
}

export type SetMySkillsParams = {
  skills: BotSkill[]
}

export type BotMethodName =
  | "getMe"
  | "getSpace"
  | "getChat"
  | "getChatHistory"
  | "getMessages"
  | "searchMessages"
  | "createThread"
  | "createReplyThread"
  | "getMyCommands"
  | "getMySkills"
  | "createAgent"
  | "getAgent"
  | "getMyAgents"
  | "updateAgent"
  | "deleteAgent"
  | "setMyCommands"
  | "deleteMyCommands"
  | "setMySkills"
  | "deleteMySkills"
  | "sendMessage"
  | "editMessageText"
  | "editMessageActions"
  | "deleteMessage"
  | "deleteMessages"
  | "forwardMessage"
  | "forwardMessages"
  | "pinMessage"
  | "unpinMessage"
  | "getChatParticipant"
  | "getChatParticipantCount"
  | "getContacts"
  | "addThreadParticipant"
  | "removeThreadParticipant"
  | "setThreadTitle"
  | "sendReaction"
  | "deleteReaction"
  | "answerMessageAction"
  | "sendChatAction"
  | "getFile"
  | "uploadFile"
  | "getUpdates"
  | "setWebhook"
  | "deleteWebhook"
  | "getWebhookInfo"

export type BotMethodParamsByName = {
  getMe: undefined
  getSpace: GetSpaceParams
  getChat: GetChatParams
  getChatHistory: GetChatHistoryParams
  getMessages: GetMessagesParams
  searchMessages: SearchMessagesParams
  createThread: CreateThreadParams
  createReplyThread: CreateReplyThreadParams
  getMyCommands: undefined
  getMySkills: undefined
  createAgent: CreateAgentParams
  getAgent: GetAgentParams
  getMyAgents: undefined
  updateAgent: UpdateAgentParams
  deleteAgent: DeleteAgentParams
  setMyCommands: SetMyCommandsParams
  deleteMyCommands: undefined
  setMySkills: SetMySkillsParams
  deleteMySkills: undefined
  sendMessage: SendMessageParams
  editMessageText: EditMessageTextParams
  editMessageActions: EditMessageActionsParams
  deleteMessage: DeleteMessageParams
  deleteMessages: DeleteMessagesParams
  forwardMessage: ForwardMessageParams
  forwardMessages: ForwardMessagesParams
  pinMessage: PinMessageParams
  unpinMessage: UnpinMessageParams
  getChatParticipant: GetChatParticipantParams
  getChatParticipantCount: GetChatParticipantCountParams
  getContacts: GetContactsParams
  addThreadParticipant: AddThreadParticipantParams
  removeThreadParticipant: RemoveThreadParticipantParams
  setThreadTitle: SetThreadTitleParams
  sendReaction: SendReactionParams
  deleteReaction: DeleteReactionParams
  answerMessageAction: AnswerMessageActionParams
  sendChatAction: SendChatActionParams
  getFile: GetFileParams
  uploadFile: UploadFileParams
  getUpdates: GetUpdatesParams
  setWebhook: SetWebhookParams
  deleteWebhook: DeleteWebhookParams
  getWebhookInfo: undefined
}

export type BotMethodResultByName = {
  getMe: GetMeResult
  getSpace: GetSpaceResult
  getChat: GetChatResult
  getChatHistory: GetChatHistoryResult
  getMessages: GetMessagesResult
  searchMessages: SearchMessagesResult
  createThread: CreateThreadResult
  createReplyThread: CreateReplyThreadResult
  getMyCommands: GetMyCommandsResult
  getMySkills: GetMySkillsResult
  createAgent: CreateAgentResult
  getAgent: GetAgentResult
  getMyAgents: GetMyAgentsResult
  updateAgent: UpdateAgentResult
  deleteAgent: DeleteAgentResult
  setMyCommands: EmptyResult
  deleteMyCommands: EmptyResult
  setMySkills: EmptyResult
  deleteMySkills: EmptyResult
  sendMessage: SendMessageResult
  editMessageText: EditMessageTextResult
  editMessageActions: EditMessageActionsResult
  deleteMessage: EmptyResult
  deleteMessages: EmptyResult
  forwardMessage: ForwardMessageResult
  forwardMessages: ForwardMessagesResult
  pinMessage: EmptyResult
  unpinMessage: EmptyResult
  getChatParticipant: GetChatParticipantResult
  getChatParticipantCount: GetChatParticipantCountResult
  getContacts: GetContactsResult
  addThreadParticipant: EmptyResult
  removeThreadParticipant: EmptyResult
  setThreadTitle: EmptyResult
  sendReaction: EmptyResult
  deleteReaction: EmptyResult
  answerMessageAction: EmptyResult
  sendChatAction: EmptyResult
  getFile: GetFileResult
  uploadFile: UploadFileResult
  getUpdates: GetUpdatesResult
  setWebhook: SetWebhookResult
  deleteWebhook: DeleteWebhookResult
  getWebhookInfo: GetWebhookInfoResult
}

export type BotMethodParams<M extends BotMethodName> = BotMethodParamsByName[M]
export type BotMethodResult<M extends BotMethodName> = BotMethodResultByName[M]
export type BotMethodEnvelope<M extends BotMethodName> = BotApiEnvelope<BotMethodResult<M>>
