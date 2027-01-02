# Content storage encryption

Server-side encryption at rest (not end-to-end): the server decrypts content to deliver messages and run features.

## Coverage

- Encrypted: message text, entities, rich blocks, translations, attachment content, thread titles/descriptions/emoji, reactions, staged filenames, preview site names, external-task URLs, voice waveforms, sticker pack titles, sticker emoji and keywords, sticker reports, legacy server drafts, protocol replay results (separate replay cipher).
- Keyed lookups: thread titles (scoped to space or home-thread owner, JS lowercase + ASCII trim) and reactions use HMAC equality tokens; URL-preview and image-job fingerprints are HMAC-SHA-256.
- Not encrypted: IDs, relationships, timestamps, sizes, MIME types, digests, provider identifiers. R2 media relies on provider encryption.

## Format

- Code: `src/modules/encryption/contentEncryption.ts` (also `encryptMessage.ts`, `chatTitleStorage.ts`).
- Envelope `inline-content:v1:` + nonce (12 B) + ciphertext + tag (16 B); text fields base64 the bytes. AES-256-GCM, AAD is the field purpose (not row identity). 1 MiB per-value cap.
- Keys derived by HKDF-SHA-256 from `ENCRYPTION_KEY` (64 hex chars).
- Readers accept legacy plaintext. Unknown/malformed marked values and plaintext starting with `inline-content:` throw instead of falling back.

## Invariants

- **Never replace `ENCRYPTION_KEY`**: existing ciphertext and lookup indexes depend on it. There is no rotation. Back it up separately from database backups.
- Never replace an existing `INLINE_PROTOCOL_REPLAY_KEY_RING_JSON`; retained replay results need their original keys.
- Drizzle codecs encrypt/decrypt automatically. Raw SQL bypasses them: raw writers must use the encryption helper, and never compare ciphertext for equality (use the keyed tokens).
- Once the backfill installs its no-plaintext CHECK constraints, writes fail with `CONTENT_ENCRYPTION_WRITES=false`. Rollback is only to releases that understand the format, with the same keys and flags.
- `log.traceContent` (`src/utils/log.ts`) prints content only with `NODE_ENV=development` and `LogLevel.TRACE`, never to Sentry. Use it, not regular logs, for authored content.
- Encrypting columns does not erase old plaintext in WAL, replicas, snapshots or backups.

## Env vars

| Variable | Value |
| --- | --- |
| `ENCRYPTION_KEY` | 32-byte hex root key |
| `CONTENT_ENCRYPTION_WRITES` | `true`/`false` (default `false`) |
| `INLINE_PROTOCOL_REPLAY_KEY_RING_JSON` | `{"activeId":"…","keys":{"…":"<base64 32 B>"}}` |
| `INLINE_PROTOCOL_ENCRYPT_REPLAY_RESULTS` | `true`/`false` (default `false`; `true` requires the ring) |

Use the same values on every API process and worker.

## Enabling on a deployment

Migration `0149_content-storage-encryption` adds the columns and indexes (applied by the normal migrate step; see [fly-deployment.md](fly-deployment.md)).

1. Back up the database and verify a restore. Keep the matching keys.
2. Deploy this release everywhere with both write flags `false`.
3. Verify (read-only): `bun /usr/src/app/server/dist/encrypt-content.js --database <name>` must print `"status":"verified"` (nonzero `remaining` is fine).
4. Set both write flags `true`, restart every writer, then run:
   `bun /usr/src/app/server/dist/encrypt-content.js --database <name> --apply --backup-verified --readers-ready`
5. Require `"status":"complete"`, all `remaining` 0, exit 0.

From a checkout: `bun run db:encrypt-content --database <name>` in `server/`.

Backfill notes (`scripts/encrypt-content.ts`):

- Checks `--database` against the URL and `current_database()`, takes an advisory lock (one runner), processes batches (`--batch-size` 1..500, default 100) within a budget (`--max-minutes` 1..120, default 20).
- Rerun the same command after interruption; it rescans from the start (no saved cursor) and skips already-converted rows.
- Conflicting message copies or cipher/key failures stop the run. Investigate on a restored copy; do not replace keys, edit rows or drop the checks.
