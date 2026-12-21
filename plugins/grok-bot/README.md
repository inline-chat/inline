# Inline for Grok Bot

Connect Inline to your Grok Bot. Your Bot can then read Inline threads, search history, open subthreads and reply in Inline work chat, instead of answering one relayed line.

This is a Grok Bot plugin in the Cursor marketplace format. It has the hosted Inline MCP server and two skills:

- `skills/inline/`: the general Inline skill. It is a byte-for-byte copy of the repository's canonical [`skills/inline/`](../../skills/inline).
- `skills/inline-grok-bot/`: what a Grok Bot does when it is woken from Inline. It reads the thread first, does the work, and replies once, in the right place.

## Install

When the plugin is listed, ask your Bot "Add the Inline app", or open **Connect apps** in Grok Bot and add **Inline**. Sign in to Inline when the **Connect** card asks. In the Inline sign-in page, choose the spaces, DMs and home threads the Bot may use.

Until then, you can add the server by hand. In the Grok Bot desktop app, open **Connect apps** and choose **Add a custom connector**. Pick **Remote HTTPS** and enter `https://mcp.inline.chat/mcp/v2`, with no headers and no client ID. This adds the tools but not the skills.

## How it works

- **One connection per account.** Grok Bot apps are account-wide. Every Bot on the account uses the same Inline sign-in and acts as that Inline user. Messages a Bot sends through these tools show "Sent via" under them.
- **Sign-in.** Inline uses OAuth 2.1 with PKCE and dynamic client registration. Inline's registration endpoint accepts `https` and loopback callbacks, and rejects custom schemes such as `grokbot://`. So `mcp.json` sets `"placement": "server"`, which makes Grok Bot connect and sign in through its hosted MCP path, with an `https` callback.
- **No live updates.** Grok Bot doesn't support MCP Events yet, so the Bot isn't told when someone replies in Inline. It reads the thread when it is woken, or from a routine.
- **Woken from Inline.** The Inline bridge (`inline setup grok-bot`) relays Inline messages to your Bots. With this plugin, the Bot can read the whole thread before answering.

## Maintenance

- The plugin is Grok Bot only: `minClientVersions.cursor` is `never` in `.cursor-plugin/plugin.json` and in the repository's `.cursor-plugin/marketplace.json`.
- When the canonical skill changes, copy it again and check:

  ```sh
  rm -rf plugins/grok-bot/skills/inline && cp -R skills/inline plugins/grok-bot/skills/inline
  bun --no-env-file scripts/check-grok-bot-plugin.mjs
  ```

- The marketplace doesn't pick up changes from the repository by itself. After a change, bump `version` and ask Cursor to re-index the plugin.

## Support and policies

- [Documentation](https://inline.chat/docs)
- [Privacy policy](https://inline.chat/legal/privacy)
- [Terms of service](https://inline.chat/legal/terms)
