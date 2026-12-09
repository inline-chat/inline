# Provider avatar defaults

Runtime avatars embedded by the CLI bridge for provider bots: `codex.png`, `claude.png`,
`opencode.png`, `amp.png`, `pi.png` (an original π mark), `dots.png` (ChatGPT Dots; an original
neutral mark, not OpenAI branding), `grokbot.png` (a plain star, not xAI branding;
at runtime each bot gets its own Grok shape and color).

- Each is a square 512 x 512 PNG under the bridge's 512 KiB upload limit.
- Setup updates a bot's avatar only while it is still Inline-managed; user-customized
  avatars are kept.
- Claude uses an opaque RGB `249, 248, 244` background, not transparency.
- The `.svg` files are source/reference previews. Codex, OpenCode, Pi and Dots are vector;
  Claude and Amp embed their raster PNG.
