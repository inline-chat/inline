# OpenClaw plugin instructions

- Support OpenClaw `>=2026.11.1`, minimum-only: never add an upper bound to the host peer or plugin API range. `0.0.72` is the legacy line for `2026.8.2` through `2026.10.x`.
- 1.0 uses only the host's async SDK APIs and `MessagePresentation`. Don't reintroduce the deprecated synchronous calls or the InteractiveReply bridge; the first January 2027 stable host removes them.
- CI tests at most three hosts: the minimum, one intermediate when the floor and `latest` differ, and npm `latest`. A pinned development host is build provenance, not a support cap.
- `README.md` compatibility table: exactly six rows (current line plus five past; a `Next (unreleased)` row counts), enforced by `src/manifest.test.ts`; `release:npm openclaw` rotates it. Each row lists plugin version, OpenClaw host range, Inline realtime SDK version, status and migration notes. Update it whenever the plugin version, host requirement or SDK dependency changes.
- Dropping host support: add the legacy line to the table and change `peerDependencies.openclaw`, `openclaw.install.minHostVersion`, `openclaw.compat.pluginApi`, `openclaw.build.openclawVersion` and `src/manifest.test.ts` together.
- Before a release, compare the latest OpenClaw changelog/API against SDK imports, channel routing, native command status, native approvals and system event options.
