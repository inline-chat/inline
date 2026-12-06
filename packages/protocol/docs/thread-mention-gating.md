# Inline Follow and Mention Resolution

How Inline integrations decide whether an unmentioned group message may wake an
agent. Creating follow state (server) and consuming it (integrations) are
separate decisions.

## Canonical signal

The current bot user's `Dialog.followMode` from `GET_CHAT`.
`DialogFollowMode.FOLLOWING` means follow-up messages may wake the bot without
a mention; `UNFOLLOWED` means they may not. Reply-thread status is
`parentMessageId`, never `parentChatId` alone.

## Creating follow state (server)

`server/src/modules/threadAutoFollow.ts` (`resolveThreadAutoFollowUserIds`),
called from `messages.sendMessage.ts`; `messages.createSubthread.ts` follows
a new reply thread for its creator and anchor author.

- Only `thread` chats can follow.
- People: the sender follows a reply thread, or a normal thread while it is
  fresh (`newMessageId <= FRESH_NORMAL_THREAD_MESSAGE_ID_LIMIT`, 15). A reply
  thread's human anchor author also follows.
- Bots follow only through the thread's opening message (first non-system
  message, within the fresh window): the bots it addresses (leading run of
  mentions/bot commands, else all of them, `getAddressedUserIds`); with no
  address, the reply thread's bot anchor author, the one bot in a two-member
  thread, or the bot-DM peer for a thread under a bot DM; otherwise a bot that
  wrote the opener.
- Users whose dialog is `UNFOLLOWED` are never auto-followed again.
- Explicit follow/unfollow (`messages.updateDialogFollowMode`) ignores
  freshness. Hermes and OpenClaw expose it as `/follow` and `/unfollow`.

Changes to which threads become followed start in this server policy.

## Consuming follow state (integrations)

`FOLLOWING` is durable: an unmentioned message may wake the bot regardless of
message count or thread kind, until the dialog is `UNFOLLOWED`. Do not reapply
a freshness check. The SDK's `isInlineFollowModeMentionGateEligible`,
`isInlineFreshThreadForMentionGate` and
`INLINE_FOLLOW_MODE_MENTION_FRESH_LAST_MESSAGE_ID_LIMIT` (50) in
`packages/sdk/src/sdk/thread-mention-gating.ts` are deprecated and must not
gate routing.

## Resolving an inbound group message

After access policy and control commands:

1. An explicit mention of this bot, or `/command@thisbot`, wakes it. The
   suffix is stripped before dispatch; `/command@otherbot` is ignored.
2. A message addressed to someone else never wakes it implicitly: it starts
   with a run of mentions that excludes this bot (only mention entities with a
   resolved user ID count), or it replies to another user or bot without
   mentioning this bot.
3. A reply to this bot may wake it, where the integration enables it.
4. Strict explicit-mention mode (Hermes `strict_mention`, OpenClaw
   `replyThreadRequireExplicitMention`) stops here: no follow-based wake.
5. `FOLLOWING` wakes it.
6. Free-response rooms (mention gating off) wake it unless the dialog is
   `UNFOLLOWED`; an explicit unfollow beats free response.
7. Otherwise keep the message as observed context only.

## Integrations

- Hermes: `_chat_follow_mode` in `plugins/hermes-agent/plugin/inline/adapter.py`
  reads `dialogFollowMode` or `dialog.followMode` from the sidecar `/chat`
  response; leading mentions from `_leading_mention_user_ids`.
- OpenClaw: `plugins/openclaw/src/inline/monitor.ts` reads `dialogFollowMode`
  from the SDK `getChat()` result (`isInlineDialogFollowing`,
  `isInlineDialogExplicitlyUnfollowed`).

## Examples

| State and message | Result |
|---|---|
| Normal thread, message 6, person sends | Sender follows (fresh). |
| Normal thread, message 80, no follow state, unmentioned | No auto-follow; does not wake. |
| Normal thread, message 80, dialog `FOLLOWING`, unmentioned | Wakes; count does not expire following. |
| Reply thread, message 500, dialog `FOLLOWING` | Wakes. |
| Any thread, dialog `UNFOLLOWED` | Follow mode and free response do not wake; mentions and replies to the bot still do. |
| Followed thread, strict mention mode | Mention required. |
| Followed thread, message starts with a mention of another person, bot not mentioned | Does not wake. |
| Mention-gated group, `/status@thisbot` | Dispatches `/status`. |
| Any chat, `/status@otherbot` | Ignored. |
