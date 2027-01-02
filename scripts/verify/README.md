# verify: end-to-end checks with proof

Runs the real server on a scratch database and drives real clients through a user's journey: SDK
clients for other people and bots, and Inline Debug in an iOS simulator through its own UI. Each run
writes a report with a pass/fail table and evidence (screenshots, payloads, events, logs) to
`.verify/runs/<time>-<scenario>/report.md`. No Docker: it uses the brew Postgres and Redis.

```bash
bun run verify run all              # every scenario; starts and stops the stack
bun run verify run chat-roundtrip-ios --keep-up
bun run verify up | status | logs | down | reset
bun run verify sim build            # Inline Debug for the verify simulator (cold ~5 min, then incremental)
bun run verify sim build-driver     # the UI step runner (~10 s)
```

## Which check for which change

| change | check | time |
| --- | --- | --- |
| server logic, RPC, permissions, updates | a scenario with `Actor`s (SDK clients) against the real server | ~1 s |
| push payloads, notification extension | outbox assertions + the iOS app receiving a real APNs push | ~30 s |
| iOS UI, chat flows | a VerifyDriver journey in the real app (sign-in is automatic) | ~25 s |
| share extension | `share-extension-ios`: the driver's host app opens the share sheet with any items | ~2 min |
| Android sync, storage, sending | `android-core`: the app's core plays a new person, without a phone (needs Java 21 and the Android SDK, see `android/AGENTS.md`) | ~20 s |
| unit-level rules | server `bun test`, Apple `bun run check` | as is |
| macOS UI | `scripts/macos/timeline-journey`, `--*-harness` flags, `scripts/macos/drive-inline-dev.sh` (they take focus or need a signed-in profile) | |
| agent bridges | `live_render` lab in `cli/src/bridge/v2/live_render.rs` (real model runs) | minutes |

Start from the closest scenario in `scenarios/`: `notification-buttons` (server only),
`notification-buttons-ios` (push, banner, long-press, background action), `notification-reply-ios`
(typing in a notification, the app ended, the server unreachable), `chat-roundtrip-ios`
(DM in, reply from the composer out), `stickers` (a pack made, shared, sent and downloaded, server only),
`stickers-ios` (the picker, search, suggestions and pack page in the app) and `gifs` (a GIF sent, kept,
sent on, published and searched, and one that stays on KLIPY, server only).

## Writing a scenario

```ts
export const scenario: Scenario = {
  name: "my-change", title: "what a user sees, in one line",
  async run(proof, ctx) {
    const me = await proof.step("account", () => signIn(ctx.email("person")))
    const bob = await proof.step("Bob connects", async () => {
      const a = await signIn(ctx.email("bob"), { firstName: "Bob" })
      const actor = await Actor.connect(a.token, a.userId); ctx.cleanup(() => actor.close()); return actor
    })
    const app = await proof.step("app signed in", () => readyApp(ctx.email("person"), join(proof.dir, "signin")))
    await proof.step("the app shows it", () => {
      const r = drive(app.udid, [{ activate: appBundleId }, { tap: "Bob" }, { shot: "chat" }], join(proof.dir, "device"))
      proof.expect(r.ok, `driver: ${r.failure}`)
    })
  },
}
```

- `lib/actors.ts`: `signIn` (the real email-code flow), `Actor` (SDK client with `waitForEvent`),
  `createBot`, `ensureDm`, `FakeDevice` (registers a push device and decrypts its pushes), `readPushes`.
- `lib/sim.ts`: `drive` (steps, then a result), `driveInBackground` (steps that wait for something the
  host does next; `reached(n)` resolves when step n passes), `screenshot`, `logs`.
- `proof.step`, `proof.expect`, `proof.attach` build the report. Use a `ctx.runId` marker in text so
  queries match this run, not an earlier one.

Driver steps (`apple/VerifyDriver`, XCUITest; no Simulator.app window, no focus taken): `launch`,
`activate`, `tap`, `tapIfPresent`, `press` (long press; `offset: [x, y]` moves it from the element's middle), `swipe`, `type`, `clear`, `typeFile` (types a
host file, such as a sign-in code), `wait`, `waitGone`, `assertNo`, `if`/`then`/`else`, `appState`,
`home`, `sleep`, `shot`, `tree` (accessibility dump). Add `in: "springboard"` to act on banners,
alerts and the home screen. A query matches an identifier or label exactly, then a label that
contains the text, so prefer full labels ("Send" also matches "Send Nudge"). `tap` takes `exact: true`
to leave out the second kind. `at: [x, y]` taps a point, for what has no element; with `duration` it
holds and with `to: [x, y]` it drags.

## Dev outbox (server)

With `NODE_ENV=development` and `INLINE_DEV_OUTBOX=<dir>` the server writes every email to
`emails.jsonl` (sign-in codes to `codes/<email>.txt`) and every APNs push to `pushes.jsonl`.
`INLINE_DEV_OUTBOX_APNS=1` also sends pushes to APNs (sandbox), which is how the simulator gets them.
`verify up` sets both, runs on `:8000` (the debug apps' host) with database `inline_verify`, and
refuses to start if another server holds the port.

## Learned the hard way

- `simctl push` does not run the notification service extension: the banner shows the fallback
  text. Real APNs to the simulator does, so push checks go through APNs.
- In the simulator a notification's buttons open from a long press on the live banner, not from
  Notification Center. Start the driver before the push (`driveInBackground`) so it is watching.
- The app keeps drafts and its account across runs: clear the composer, and use the same
  `ctx.email("person")` for the app user.
- Simulator timing is only meaningful on a quiet machine (no sibling `xcodebuild`).
