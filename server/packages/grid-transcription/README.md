# Grid transcription worker

Separate Node process that captures authorized LiveKit microphone tracks, segments each
speaker's audio with Silero VAD, transcribes it and posts finalized turns through the API's
Grid transcription thread. The Bun API never imports the native RTC runtime. The feature
is gated; this package does not activate capture by itself.

- `meeting` (default): Soniox `stt-rt-v5`, signed16LE mono 16 kHz.
- `standard`: OpenAI `gpt-transcribe`, signed16LE mono 24 kHz.
- Automatic language; no translation or provider diarization. Speaker comes from the
  LiveKit microphone identity/SID joined with the API membership manifest.

## Modules

- `daemon.ts`: advertises availability, claims one room per boot-unique worker ID, renews
  its 15 s lease every second. Capture is capped at two hours.
- `supervisor.ts`, `watchdog.ts`: own one native room child (`room-child.ts`) with mutual
  heartbeats; stalls, expiry or failed startup escalate TERM to KILL. Another claim waits
  until the watchdog sees the OS exit and the API acknowledges it.
- `room-worker.ts`: `autoSubscribe:false`; only tracks matching current API membership,
  participant, microphone source and SID are captured, rechecked on every write.
- `track-worker.ts`: per-speaker serial VAD → admission → commit. Admission happens before
  audio reaches a provider; queue overflow or stuck processing ends capture. Provider loss
  never stops capture: it reconnects with backoff (0.5 s to 30 s) and resends unfinished
  turns; a turn failing five times is retired empty. Sockets close after 15 s idle and
  rotate before 9 minutes or 900 turns.
- `silero.ts`, `segmenter.ts`: verifies the vendored model's SHA256; 300 ms preroll, ends
  after 550 ms silence (200 ms after 6 s), max 10 s per turn.
- `socket.ts`, `providers/`: bounded realtime provider sockets; emit only finalized turns.
- `spool.ts`, `recovery.ts`, `batch.ts`: with a spool configured, admitted audio is sealed
  to disk until its final is stored. Stale or handed-off turns are transcribed through the
  provider's file API (Soniox `stt-async-v5` / OpenAI `gpt-transcribe`) and stored via the
  `late` route, up to 24 h after admission.

Stop: the API closes admission immediately; the worker sees it on its next renewal
(~1 s) and closes intake. An already-admitted turn may include audio from that gap.
A native failure needs a fresh explicit Start; there is no automatic capture takeover.

## API

`POST /_internal/grid-transcription/{heartbeat,claim,renew,admit,final,stopped,late}`.
Heartbeat and claim use the shared worker secret; the rest use the run token. Admission
returns an immutable segment ID; `final` is idempotent per ID. The API rechecks Space,
destination, speaker and run authority when persisting.

## Environment

The worker reads only these (no env files; never prints credentials):

| Variable | Meaning |
| --- | --- |
| `GRID_TRANSCRIPTION_API_URL` | API HTTPS origin (loopback HTTP allowed for labs; no path prefix). |
| `GRID_TRANSCRIPTION_WORKER_SECRET` | Worker-control bearer secret, matching the API. |
| `GRID_TRANSCRIPTION_MODEL` | `meeting` (default) or `standard`; must match the API. |
| `GRID_TRANSCRIPTION_SPOOL_DIR` | Optional absolute path on a persistent private volume. |
| `GRID_TRANSCRIPTION_SPOOL_KEY` | Base64 32-byte AES-256-GCM key; required with the directory; keep it stable. |
| `GRID_TRANSCRIPTION_SPOOL_MAX_MB` | Spool cap (default 2048); when full, capture continues in memory only. |
| `GRID_TRANSCRIPTION_ROOMS` | Concurrent rooms, 1–64 (default 2), each with its own daemon and child (worker rows `1..N`). |
| `GRID_TRANSCRIPTION_WORKER_ID` | Optional 1–40 char label (`a-zA-Z0-9_-`); a UUID is appended. |
| `SONIOX_API_KEY` | Needed to advertise readiness for `meeting`. |
| `OPENAI_API_KEY` | Needed to advertise readiness for `standard`. |

A missing key for the selected model advertises `ready:false` and never claims work.
Provider keys reach the native child over IPC, not argv or inherited env.

## Build and run

Native deps: `@livekit/rtc-node` 1.1.0, `onnxruntime-node` 1.24.3. The Silero model is
copied into `dist` at build. The `Dockerfile` (build from the repo root) runs on
`node:24-bookworm-slim`; Alpine/musl is not supported.

```sh
bun --no-env-file run build
node dist/daemon.js
```

Keep it a separate service from the SFU and API, and give shutdown enough time for native
exit and the final API acknowledgement.

## Validation

```sh
bun --no-env-file run typecheck
bun --no-env-file run test
bun --no-env-file run lint
bun --no-env-file run build
```

`GRID_TRANSCRIPTION_TEST_NODE=/absolute/path/to/node` selects Node for process tests.

`qualify` sends one signed16LE mono `.pcm` (100 ms–12 s, at the model's rate) to a provider
in real time. It reads `GRID_TRANSCRIPTION_SONIOX_API_KEY` / `GRID_TRANSCRIPTION_OPENAI_API_KEY`,
not the daemon keys. `--out` writes a 0600 transcript file and never overwrites.

```sh
node dist/qualify.js --model standard --pcm /absolute/path/short-24k-mono.pcm
node dist/qualify.js --model meeting --pcm /absolute/path/short-16k-mono.pcm --out /absolute/path/result.json
```
