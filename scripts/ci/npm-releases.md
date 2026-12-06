# npm releases

Package keys: `protocol`, `bot-api-types`, `bot-client`, `realtime-sdk`, `openclaw`,
`hermes-agent`, `chat-sdk` (`scripts/ci/release-tag.mjs`). Stable versions publish to
`latest`; prereleases must start with `alpha`, `beta` or `next` and use that dist-tag.

```sh
# Preview the version files; changes nothing.
bun run release:npm bot-api-types --version 0.1.4-alpha.1 --dry-run

# Commit the version, push main, wait for CI, then tag and watch publication.
bun run release:npm bot-api-types --version 0.1.4-alpha.1 --yes
```

Other flags: `--tag <tag>` (require a dist-tag), `--no-watch` (don't wait for publication).

## What it does

- Needs clean tracked files and index. Updates only the package's version and its
  `bun.lock` entry (plus Hermes's runtime version carriers or OpenClaw's compatibility
  table), commits, pushes to main, waits for that commit's release CI jobs, then pushes an
  annotated `<package>-vX.Y.Z` tag. Never force-pushes or moves a tag.
- Before any commit (also `--dry-run`) it builds and packs the candidate the way the publish
  workflow does: outside the workspace, against the registry dependency versions. A package
  that imports an unpublished workspace change stops here, before its tag exists; release
  that dependency first and pin it. Hermes uses its own staging helper.
- If CI or a push fails, rerun the same command; it resumes without a new version commit.
- Don't edit version numbers by hand. Internal dependency requirements are not rewritten:
  publish a changed dependency first if a dependent names an unpublished version.
- `npm-publish.yml` checks the tag matches the committed version, builds with registry
  dependencies outside the workspace, and installs and imports the packed artifact.
- A separate publisher job (environment `npm-publish`, npm OIDC, npm 11.21.0) publishes the
  retained bytes without lifecycle scripts, verifies the public tarball and creates GitHub
  release notes. There is no npm token fallback. Publications per package queue.

## Verify and retry

```sh
npm view @inline-chat/bot-api-types@0.1.3-alpha.1 dist.integrity dist.tarball
npm view @inline-chat/bot-api-types dist-tags --json
# Retry only failed jobs to reuse the retained bytes.
gh run rerun RUN_ID --failed --repo inline-chat/inline
```

- An identical existing version is verified and skipped; missing notes or channel updates
  are repaired; a newer channel is never moved backward.
- Conflicting bytes or a moved tag fail. Never overwrite a published version; reuse the
  original retained artifact or release a new version.
- Trusted publishers must name `inline-chat/inline`, `npm-publish.yml` and the
  `npm-publish` environment; channel repair also needs npm's **Allow npm dist-tag** setting.
