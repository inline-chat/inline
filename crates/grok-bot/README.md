# inline-grok-bot

Experimental bridge between Grok Bot (grok.com/bot) and Inline: each of your
Grok bots becomes an Inline bot you can chat with, including files, reactions
and answers to its questions.

> **Experimental and unofficial.** This is not affiliated with or endorsed by
> xAI. It uses the same private API as Grok Bot's web app, signed in with your
> own grok.com session, and may stop working at any time. Use it at your own
> risk; we make no promises that it works and accept no responsibility for
> what happens to your Grok or Inline accounts. We'll replace it with an
> official integration when one exists.

Set up with the Inline CLI (built with the `grokbot` feature):

```bash
inline setup grok-bot
```

It signs you in once in a Chrome window on a profile the bridge owns, keeps
only the session cookie (owner-only, on your machine), and reads your bots'
avatar shapes from Grok's own avatar picker. Each drawn avatar is cached
beside the bridge state, so a bot keeps its avatar if the picker can't be read
again; a bot with no Grok look gets the bundled Grok Bot image. Bots you add
or delete in Grok are added or deleted in Inline while the bridge runs.
