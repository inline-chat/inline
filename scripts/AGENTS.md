# Instructions for scripts

- `scripts/` holds build, proto generation, release and repo helpers; prefer them over one-off shell commands. Entry points are in `package.json` here and at the root.
- Checks from `scripts/`: `bun run typecheck`, `bun run lint`, `bun run test`.
- Never print secrets, tokens, OTPs or env-file values. Release scripts use authenticated tools and publish; run them only with authorization for that exact release.
- CLI release: from the root, `bun run release:cli --version <v> [--dry-run]` pushes the `cli-v<v>` tag and `cli-release.yml` publishes.
- npm packages: from the root, `bun run release:npm <package> --version <v> [--dry-run]`.
- macOS direct (Sparkle/DMG) release: `cd scripts && bun run macos:release-app -- --channel <stable|beta|tip>`.
- create-dmg for releases is pinned in `scripts/macos/dmg/package-lock.json`. CI installs it with `npm ci --ignore-scripts` and rebuilds only its native modules; bump it there, never with a global install in CI. Locally, `npm ci --prefix scripts/macos/dmg --ignore-scripts && npm rebuild --prefix scripts/macos/dmg fs-xattr macos-alias` installs the same tree, and releases prefer it over a global create-dmg.
- macOS update signing key: `cd scripts && bun run macos:rotate-sparkle-key` checks that a swap can start; `--apply` does it and saves both keys to 1Password first. Run `--apply` only when asked for that exact swap.
