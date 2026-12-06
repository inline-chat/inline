# Instructions for scripts

- `scripts/` holds build, proto generation, release and repo helpers; prefer them over one-off shell commands. Entry points are in `package.json` here and at the root.
- Checks from `scripts/`: `bun run typecheck`, `bun run lint`, `bun run test`.
- Never print secrets, tokens, OTPs or env-file values. Release scripts use authenticated tools and publish; run them only with authorization for that exact release.
- CLI release: from the root, `bun run release:cli --version <v> [--dry-run]` pushes the `cli-v<v>` tag and `cli-release.yml` publishes.
- npm packages: from the root, `bun run release:npm <package> --version <v> [--dry-run]`.
- macOS direct (Sparkle/DMG) release: `cd scripts && bun run macos:release-app -- --channel <stable|beta|tip>`.
