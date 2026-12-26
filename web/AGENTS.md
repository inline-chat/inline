# Inline for the web

The app at `app.inline.chat` (today a team preview at `alpha.inline.chat`). Solid 2 views, StyleX, our own signals, and an account core in a worker with SQLite. The Mac app (`../apple`) is the reference for behaviour and look: when in doubt, do what it does.

## Where things are

- `src/app`: start-up, the shell, panes. `src/features/*`: one folder per part of the app. `src/core`: the worker's entry and the demo account. `src/sw`: the service worker.
- `packages/client`: the core (connection, sync, outbox, SQLite, media). `core-protocol`: the messages between page and core. `link`: how tabs share one core. `reactive`: signals, the view store, the Solid bindings.
- `packages/ui`: our UI kit. `view`: view models, navigation, commands. `timeline`, `composer`, `chat-ui`: the message list, the message input, message content.
- `tooling`: checks and labs.

## What the owner wants

- Solid 2 with a thin view layer: no effects, no Suspense or `lazy`, no heavy context or component state. Logic lives in plain classes that can be tested without a browser.
- Our own core, composer, navigation and UI kit. Styling is StyleX.
- Local first: the first frame is complete from what is on the device. No flicker, no spinner for data we have.
- A strict content policy with Trusted Types: no third-party or inline scripts, no HTML built from strings, people's uploads on another origin.
- Speed and correctness a person can feel, and good tests.
- No change to the server, the protocol or the server's database without asking first.

Everything else is yours to decide. If something here or in the code gets in the way of a better app, change it. A limit, budget or process step needs a person who is better off because of it; otherwise leave it out.

## Traps

- A `.get()` or a prop read into a constant in a component body never updates. Read it in the JSX or in a function.
- `{...sx(...)}` from `@inline/ui/solid` when a StyleX argument calls a function: `stylex.attrs` breaks on some calls.
- IDs are strings. As JavaScript numbers they lose digits.
- Never delete or reset a local database to get past a problem: it can hold drafts and unsent messages.
- Message text comes from strangers: text nodes only, and every link through `safeLink`.

## Checking your work

`bun run typecheck`, `lint`, `test`, `test:packages`, then look at it: `bun run dev` and `http://localhost:8001/?demo=team`, light and dark, wide and narrow. `bun run check:browser` runs the real app in headless Chrome. Write a test for behaviour you change.

Guides, when you touch the area: [core](docs/core.md), [views](docs/views.md), [timeline and composer](docs/timeline-and-composer.md), [running, testing and deploying](docs/running.md).
