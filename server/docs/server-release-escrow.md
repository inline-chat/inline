# Server release escrow

`scripts/docker/server-release-escrow.ts` (repo root) bundles an already-built release so it can be redeployed without GitHub or a registry: the two image archives plus the exact committed server build context. It never builds, runs Docker, fetches packages, touches credentials, uploads or deploys. No workflow calls it.

## Capture

Inputs: uncompressed single-image `docker save` archives of the same commit, Linux AMD64 runtime (Fly) and Linux ARM64 Coolify (Hetzner), taken from the qualified release.

```sh
bun --no-env-file scripts/docker/server-release-escrow.ts capture \
  <commit> runtime-amd64.tar coolify-arm64.tar <new-directory>
```

- Refuses an existing destination and symlinks. Exports only committed sources (no env/credential files, no dirty files). Checks each image's revision label, platform and config checksum.
- Writes `source/source.json`, copies of the escrow tools under `tools/`, and `escrow.json` last (byte counts, SHA-256s, image config identity). A capture without `escrow.json` is incomplete; don't reuse it.
- Prints `manifestSha256`. **Store it outside the bundle** (trusted release record); it is what authenticates the bundle later.

## Verify

```sh
bun --no-env-file scripts/docker/server-release-escrow.ts verify <directory> <manifest-sha256>
```

- Rejects changed, missing or extra files, unsafe paths and symlinks. Never extracts or runs image content.
- Prefer a trusted copy of the verifier; the bundled `tools/` copy works without a checkout but can't authenticate itself.
- Success (`archive-bytes-and-image-config-only`) proves byte identity, source label and platform only. Docker import, startup, migration compatibility and rollback safety still need checking on the target host.

## Not covered

Uploading to independent storage, credentials/keys/config, an offline image path for Coolify, a release runner without GitHub Actions, and a dependency kit for building new source are all outside this tool.
