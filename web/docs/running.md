# Running, testing and deploying

## Running

From `web/`:

- `bun run dev` serves on port 8001, the one the API accepts from a local page.
- `/?demo=team` is a small company written by hand, with every kind of message. `small`, `medium` and `large` (3,000 chats) are generated. The demo runs the real core against a simulated server in the worker; it is never in a production build.
- `/lab-ui.html`, `lab-theme`, `lab-content`, `lab-messages`, `lab-timeline`, `lab-storage`, `lab-perf` show parts on their own.

In the demo the console has `__inlineDemo`. Commands are in `packages/client/src/testing/demo-protocol.ts`:

```js
const d = __inlineDemo
d.status.get().samples                                        // where each kind of message is
await d.send({ kind: "deliver", content: "photo" })           // a message arrives
await d.send({ kind: "agent", action: "start" })              // an agent writes, 40 updates a second
await d.send({ kind: "activity", level: "busy" })
await d.send({ kind: "network", online: false })
await d.send({ kind: "faults", latencyMs: 800, lossRate: 0.1 })
await d.send({ kind: "globalSearch", available: false })      // the server refuses searches over all chats
await d.send({ kind: "media", uploadLatencyMs: 1500, failNext: 1 })
```

Notifications are off in every browser until a person turns on the switch in Settings > Notifications, also where the browser already allows them. Nothing in the app suggests turning them on. The choice belongs to one account in one browser (`src/features/notifications/switch.ts`); where the browser has Web Push, a production build tells of messages with no tab open too (`src/features/notifications/push.ts` and `src/sw/push.ts`), elsewhere only while a tab is open. While the switch is off, the browser has no push subscription and the server knows nothing of it.

## Tests

- `bun run typecheck`, `bun run lint`, `bun run test` (the app), `bun run test:packages`.
- `bun run check:browser`: headless Chrome. Every page without errors, nothing blinking on a reload or a chat switch, photos sent sized and without a location, scroll drift, SQLite on real files, and a day's use of the demo. `--only timeline,pages` runs some of them.
- `bun run monkey --base http://localhost:8001 --seed 1,2,3`: a random person in the demo. A failure prints its seed.
- `bun run build && bun run check:production`: the real build under the real content policy. The development server cannot show a policy fault, and one once kept the app from starting.
- After changing sync, the outbox or the stores, from `packages/client`: `MODEL_SYNC_SEEDS=600 bunx vitest run src/testing/model-sync` tries new random schedules against a model of the server (about 30 s). `MODEL_SYNC_SEED=<n>` repeats one.
- Fakes to use: a scripted connection, a model server, a virtual clock and a generated account, all in `packages/client/src/testing`.
- A browser function kept on an object and called through it (`this.defer = queueMicrotask`) throws "Illegal invocation" in browsers and works in Node. Wrap it.

Speed: `/lab-perf.html?scale=large&cpu=4` in a production build prints how long people wait for things. Compare before and after on a quiet machine, interleaved.

## Deploying

A static build. Either the image, `docker build -f web/Dockerfile .` from the repository root, or `web/dist` on a host that reads `_headers`. Every response needs the headers in `tooling/hosting-headers.ts`; unknown paths get `index.html`, except under `/assets/`.

To try a production build against a local server:

```bash
VITE_SERVER_URL=http://localhost:8000 INLINE_WEB_EXTRA_CONNECT='http://localhost:8000 ws://localhost:8000' bun run build
PORT=8001 INLINE_WEB_EXTRA_CONNECT='http://localhost:8000 ws://localhost:8000' bun tooling/serve.ts dist
```

`alpha.inline.chat` is a preview for the team: other accounts are refused at sign-in (`src/app/preview-gate.ts`), it is `noindex`, and nothing public links to it. It is built from `main`. It is trusted like the app's own origin, so build it only from a protected branch.

Errors on the deployed preview go to Sentry (project `inline-web`), only from browsers where the team has signed in (`src/faults`). A report holds the version, the browser, the error's type, positions in our files and a few named states and numbers: never an error's text, an ID or a name.

A browser signs in with Google and Apple through return addresses the server knows (`WEB_PROVIDER_RETURN_URLS`). A new origin needs one there, and an entry in the API's CORS list.
