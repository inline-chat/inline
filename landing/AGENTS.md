# Instructions for landing

- `landing/` is the website: docs, legal, downloads, public join/share pages. The web app is not here (it ships on `app.inline.chat`).
- Stack: React, TanStack Start/Router, Vite, StyleX and Tailwind. Keep code SSR-safe.
- Checks from `landing/`: `bun run docs:check` for docs; `typecheck`, `lint`, `test`, `build` at checkpoints. `dev` and `build` run `docs:check` first.
- Use existing tokens and utilities; check light and dark.
- Docs Markdown is in `src/docs/content/`. Update `src/docs/sidebar.json` or `technical-sidebar.json` when navigation changes.
- Docs are concise and reference-first, with exact commands and limits.
- `src/docs/content/changelog.md` is newest first, with build numbers and download links for releases when available.
