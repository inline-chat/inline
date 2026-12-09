# Provider avatar defaults

Runtime avatars embedded by the CLI bridge for provider bots: `codex.png`, `claude.png`,
`opencode.png`, `amp.png`, `antigravity.png`, `pi.png` (an original π mark), `dots.png` (ChatGPT Dots; an original
neutral mark, not OpenAI branding). Antigravity is also an original neutral mark, not Google branding.

- Each is a square 512 x 512 PNG under the bridge's 512 KiB upload limit.
- Setup updates a bot's avatar only while it is still Inline-managed; user-customized
  avatars are kept.
- Claude uses an opaque RGB `249, 248, 244` background, not transparency.
- The `.svg` files are source/reference previews. Codex, OpenCode, Antigravity, Pi and Dots are vector;
  Claude and Amp embed their raster PNG.
