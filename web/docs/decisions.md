# Decisions

What has been decided for the web and desktop client, why, and how firm each decision is. Read this when you want to do something differently from the guides.

- **Fixed** decisions come from the project owner or protect something that is expensive to get wrong. Do not change them. If you think one is wrong, write the case and ask.
- **Default** decisions are the best current answer. Change one when you have a reason: update the row, add a line to the change log at the bottom, and carry on. Asking first is not required.

Facts about libraries and browsers here were checked in November 2026. Re-check before relying on one.

## Product and scope

| Decision | Status | Why |
| --- | --- | --- |
| One codebase for the web app, the Electron app and public pages | Fixed | One client to make excellent instead of three |
| The app lives on `app.inline.chat`; public pages on `inline.chat` | Fixed | Keeps session keys on an origin with no other content |
| Electron for Windows and Linux first; an optional Mac build after | Default | Those platforms have no native client |
| We own the core: store, sync, outbox, networking | Fixed | It is where reliability and speed come from, and it must be tunable |
| We own the UI kit; no third-party component kit | Fixed | Desktop-grade behavior and a framework-neutral base |
| We own the composer and the timeline | Fixed | The two surfaces users judge the app by |
| The native Mac app is the behavioral reference | Fixed | It already encodes the product's rules |
| Strings are English; no translation framework yet | Default | Not needed for launch; right-to-left content already works |
| A phone-first layout is not a gate | Default | The single-pane layout must be usable, no more |

## Architecture

| Decision | Status | Why | What would change it |
| --- | --- | --- | --- |
| The layer rules in `architecture.md` | Fixed | They are what makes the core portable and the view framework replaceable | |
| The core is TypeScript, not Rust compiled to WASM | Default | The TypeScript core exists and is tested; the Swift engine is the semantic reference, not shared code | A measured hot path that TypeScript cannot fix |
| The core runs in a dedicated worker; the UI sees commands and patches only | Fixed | Keeps the main thread for input and paint | |
| Named queries materialized by the core; no arbitrary SQL from the UI | Default | Bounded, testable, cheap to diff | A real need for ad hoc queries |
| Any number of tabs, one leader chosen by a Web Lock | Default | One writer and one socket per account | If following proves too costly, ship one active tab with takeover first and record it |
| No Effect in the web client | Default | Keeps the core small and its control flow explicit | A part that clearly benefits, such as the media scheduler |
| Our own navigation; no router library | Default | Panes and windows need custom navigation, and a framework-bound router blocks the move to Solid. This reverses an earlier choice of TanStack Router | If our own navigation costs more than a few hundred lines to keep correct |

## Storage and transport

| Decision | Status | Why | What would change it |
| --- | --- | --- | --- |
| SQLite WASM on the OPFS SAH-pool VFS | Default | Fastest VFS, needs no cross-origin isolation headers, single connection matches one writer | A requirement for independent connections; then measure the Web Locks VFS |
| Forward-only migrations; never reset a replica | Fixed | A replica can hold unsent work | |
| IndexedDB only for the session record | Default | Tiny, and needed before SQLite opens | |
| The boot snapshot is kept in `localStorage` | Default | It must be readable synchronously before anything else loads | Size limits, or a faster synchronous source |
| V3 secure transport is the target, V2 the fallback | Default | Matches the native clients | |
| In Electron, the same WASM SQLite in a hidden window | Default | One code path | The spike in `desktop.md` failing; then native SQLite in a utility process |

## Views and UI

| Decision | Status | Why | What would change it |
| --- | --- | --- | --- |
| Views are Solid 2 | Fixed | Owner's preference, then measured (December 2026): zero component runs on updates in deep trees where React with the compiler re-ran 312 components; mistakes are caught by lint or types; deterministic tests with `flush()` | |
| In views: no effects, no Suspense-style loading, no heavy context or component state | Fixed | Owner's rule. Keeps the view layer thin | |
| No framework-bound router, data or state library | Fixed | Same reason | |
| The stricter habits in `views.md` (portable JSX, per-region mounts) | Default | A direction, not a rule | |
| StyleX for styling | Default | Compiles to static atomic CSS, works under the content policy, and merges styles by argument order ("last wins"), which our variants and states rely on. Reviewed against Solid's options on 1 December 2026: vanilla-extract (stable; styles in separate `.css.ts` files, conflicts resolved by CSS order, so a port could silently change which style wins), Panda CSS (codegen and config; no gain for us), Macaron (unmaintained since 2024). Solid itself recommends none. The two StyleX gaps with Solid are fixed or fenced: 0.19.2 fixed dynamic styles in `stylex.attrs`; its compiler still throws on some calls in `stylex.attrs` arguments, so those go through `sx` (lint-enforced) | Another StyleX gap with Solid that `sx` cannot fence; then vanilla-extract with recipes for variants |
| Signals through our own API, implemented on `alien-signals`; Solid views track them through a per-signal mirror | Default | Small, fast, synchronous: the sync lane needs read-your-writes inside a batch, which Solid's deferred writes do not give (about 120 tests failed on `@solidjs/signals`) | Contract tests exposing a problem |
| Top layer, `<dialog>` and the Popover API for layering; our own positioning function | Default | CSS anchor positioning is newer than the browser floor | Raising the floor |
| A bounded window of real rows for long lists; no virtualizer library | Default | Selection, find in page and variable heights work natively; one scroll owner | Measured failure to meet the scroll budget |
| One `contenteditable` composer with a model; no editor library | Default | We own input behavior; EditContext is not available in every engine | |

## Platform and tooling

| Decision | Status | Why |
| --- | --- | --- |
| Browser floor: Chrome and Edge 123, Firefox 128, Safari 17.5 | Default | Covers OPFS, Popover, `light-dark()`; revisit at launch |
| Features missing in some supported engines need a fallback: `requestIdleCallback`, `scheduler.postTask` and `yield`, native scroll anchoring, EditContext, the Long Animation Frames API | Default | They are absent in Safari or Firefox at the floor |
| Vite, Vitest, Playwright, oxlint | Default | Already in use in the repository |
| electron-builder with `electron-updater` | Default | Self-updating Linux packages; see `desktop.md` |
| Remote telemetry off; local logs and a redacted diagnostics export | Default | Until the owner decides otherwise |
| Static hosting on Cloudflare; hashed assets immutable; `index.html` and the service worker never cached | Default | |
| A service worker precaches the shell; a new version waits and the app offers to reload | Default | Code is never swapped under a running session |

## Runtime dependencies

Every runtime dependency of the app is listed here with its reason. Add a row before adding a dependency.

| Package | Used by | Reason | Size (gzip) |
| --- | --- | --- | --- |
| `solid-js`, `@solidjs/web` | views | View framework | about 23 KB in the shell (React and ReactDOM were 74 KB on the same benchmark page) |
| `@stylexjs/stylex` | views | Styling runtime (small; most work is at build time) | in the shell |
| `@sqlite.org/sqlite-wasm` (3.54.1 or later: it needs `preserveOnInitFailure`) | core | Storage | about 400 KB WASM, loaded in the worker |
| `@protobuf-ts/runtime` | core, through `@inline-chat/protocol` | Wire format | worker only |
| `@msgpack/msgpack` | core | Row encoding in the replica | worker only |
| `@noble/hashes`, `@noble/ciphers` | core, through `@inline-chat/protocol` | V3 transport crypto | worker only |
| `alien-signals` | reactive | Signals implementation | about 1 KB |

State the dependency rule here only; other guides point to this table.

## Open questions

These are waiting on the project owner and are tracked outside this repository: the public sharing model (what can be shared, by whom, indexing defaults), Windows code signing, and whether to add remote error reporting.

## Change log

Newest first. One line each: date, what changed, why.

- 2026-12-26: The production build renames StyleX's classes by their place in the stylesheet (`tooling/short-class-names.ts`). Their hashes do not compress and are in the stylesheet and again in every style object: 5.2 kB of 210.5 kB initial JavaScript, and a quarter of the stylesheet. Nothing about when code loads changes. It reads the stylesheet through a function StyleX's build plugin does not document; the build stops if an upgrade takes it away, and the plugin can then go without anything else changing.
- 2026-12-23: Messages are laid out by the Mac's measures: 17 px lines at the default size, bubbles of at most 420 px, photos out to the bubble's edges, the time beside one line of words and under anything longer, agents' blocks and cards on the scale of the text. The four steps of Settings › Message Text › Line spacing are the Mac's too; a spacing somebody had picked is carried over to the step it looks like (`packages/ui/src/theme/README.md`).
- 2026-12-23: Contract, additive (UI to core worker only, not the server): `PhotoInfo.transparent` says that some of a photo is see-through, as the server has found, and `AttachmentInfo.transparent` the same for one that is being sent. Such a photo has no bubble. Until now every PNG without a caption lost its bubble, screenshots too.
- 2026-12-23: Contract, no type changed (UI to core worker only, not the server): the `chat` query also brings the rows of the chat's space and parent chat, as the `sidebar` query does, and the boot snapshot keeps them. The header names both under a thread's title, also for a thread that is in no list.
- 2026-12-23: Contract, additive (UI to core worker only, not the server): the intent `moveDialog` puts a chat somewhere else in the sidebar's own order, for dragging rows as on the Mac. It names the chats above and below; the core works out the order, so a drop beside an order it does not have is refused instead of guessed. It uses the server call pinning already uses.
- 2026-12-23: Contract, additive (UI to core worker only, not the server): Reply in Thread opens the thread at once, as on the Mac. `created` also comes with an `accepted` `createReplyThread`, and `WindowResource.replacedBy` names what to show in place of a thread that is no more: the one somebody else started first, or the chat it was started in when the server refused it. The pane goes there by itself. Unlike New Thread below, the server gives a message's thread to whoever asks, so nearly nothing can refuse it.
- 2026-12-23: New Thread and Quick Search's Create open the thread once the server has made it (one round trip), no longer before. The server can refuse it, for a name its space already has, and the reason now shows in the form with everything still filled in; the page used to leave for a thread that would never exist. The thread is in the sidebar at once. When the connection ends first it opens, and what is written in it waits (`core.md`). No contract change.
- 2026-12-23: Scrolling through history draws the rows of a page eight at a time, from the page before, instead of a page at once: the longest frame goes from 167 to 33 ms on the slowed-down CPU (`performance.md`). On iPhone and iPad, where the system undoes any scroll position set during a fling, corrections wait as a margin until the list rests; a page that arrived in the middle of a fling used to throw the reader up by all of it.
- 2026-12-23: A chat opens with a screenful of rows, and the rest of its first window (about one and a half screens) follows from 100 ms later, 20 rows a frame. The browser builds and lays out every row it is given, so this was half of what opening a chat cost: from disk 141 to 67 ms on the slowed-down CPU (`performance.md`). The rows already on screen do not move.
- 2026-12-23: The replica keeps its rollback journal between commits (`journal_mode = PERSIST`), and a catch-up publishes every 50 ms instead of once per chat. On an account with 1,100 chats the worker spent whole seconds on both (`performance.md`). No schema change: the mode is set at each open, and a build without it reads the same files.
- 2026-12-22: Contract, optional (UI to core worker only, not the server): `WindowResource.noAccess` says that the account cannot reach a chat of which nothing is stored. `failed` alone read as a loading error with Try Again, also after the account had been removed from the chat on screen.
- 2026-12-21: Contract, optional (UI to core worker only, not the server): `MediaRef.photoFile` names a photo in a message's blocks or link previews. Those images used the row's signed URL directly. They go through the core now, which gets a fresh one when it is needed.
- 2026-12-19: Contract, optional: `saveDraft.unseen` marks a draft typed before the stored one was known, and the core joins the two. Comparing revisions, which are counted per tab, dropped such text without a word when the chat was left or the page closed first.
- 2026-12-19: Contract (UI to core worker only, not the server): either end of `trimWindow.keep` may be left out. A UI that keeps the last row it knows leaves that end open, because the core can already have rows past it; with a closed end the core dropped a message that had just been sent. `WindowResource.failed` also covers a first page that was never answered (30 s), and `WindowResource.failedEdge` (`older` or `newer`) says the same of a page at an end; the timeline's reserve at that end offers Try Again.
- 2026-12-19: Paste reads HTML with `Document.parseHTML` (the HTML Sanitizer API) where the browser has it. `DOMParser` is refused by the content policy, so formatting was lost in the production build. Chosen over a third Trusted Types policy name, which would widen the content policy.
- 2026-12-19: A mouse press on a toolbar button no longer takes focus, so the caret stays in the composer; the press that closes a dialog does not reach the page. Rows press on mouse down, so a press that fell through opened a chat.
- 2026-12-19: The composer starts from the boot snapshot's draft, and text the core had not taken when the page closed is kept in `localStorage` until the next start. Hiding the draft until the core answered lost it or what was typed in the first second, and a message sent in that second was lost if the page closed. Same exposure as the boot snapshot; erased with the account.
- 2026-12-19: A draft the disk refuses is kept as the chat's draft in this window until a save commits. Leaving the chat dropped it, against the rule that a draft goes only with its commit.
- 2026-12-19: Chats open when the mouse goes down, hover and selection change at once, and an opened chat does not fade in: each delay was visible as lag.
- 2026-12-19: The shell follows the Mac's: nothing above the panes, one status line above the sidebar's buttons (the connection state moves there from the chat header, which keeps it while the sidebar is hidden), the list switch in the title's menu, notifications asked for from the footer's bell.
- 2026-12-19: The composer empties in the frame of the send and has the text back if the send is refused. The stored draft still goes only with the commit, so the invariant holds; waiting for the commit on screen read as a send that did not happen.
- 2026-12-19: Recent chats' first pages are loaded ahead (12 chats, one request at a time, once the catalog and catch-up are done), so opening one shows messages instead of a spinner.
- 2026-12-19: Contract, both optional: `WindowResource.failed` (a first page was refused; an empty window alone no longer means no messages) and `CoreResource.firstLoad` (this device has no chats yet, and whether loading them failed). `connection` now reports `updating` while catching up; `isOnline` counts it as connected.
- 2026-12-19: A browser that refuses OPFS runs in memory instead of not starting, and a full disk is told apart from other storage errors.
- 2026-12-03: The initial JavaScript is checked in CI against a 208 kB ratchet (207.1 kB measured); the target stays 200 kB. The sidebar moves its tab stop between two rows when the current row changes instead of re-placing every row.
- 2026-12-01: Guards for the Solid port: a development warning for reads that freeze, a lint list of the Solid API views may use, `sx` enforced for calls in StyleX arguments, the binding tests in Chrome plus a randomized bridge test, `attachCurrent`, and `check:browser` in CI. StyleX kept after reviewing the alternatives (see "Views and UI"), upgraded to 0.19.2.
- 2026-12-01: Views ported from React 19 to Solid 2.0.4. `@inline/reactive` stays on `alien-signals`; views read `signal.get()` directly. The React Compiler, `useSignal` and `memo` are gone. Owner's decision after the measurements in `views.md` and `reactivity.md`.
- 2026-11-17: Initial JavaScript budget reworded after the first canonical measurement (`bun run size`): 200 kB gzip on the target view framework, 235 kB while views are React (React and ReactDOM are about 67 kB of it), 160 kB signed out. The earlier single figure of 200 could not be met on React without deferring code the first frame needs. Measured 245.8 kB signed in on that day.
- 2026-11-17: Sign-out erases first. The core marks the account's storage, erases it and only then reports `signedOut`; the server logout is sent and never waited for; the page keeps the connection open until that report (bounded); an interrupted erase is finished before that storage is opened again; a sweep at boot removes storage no signed-in account owns.
- 2026-11-17: A V3 revocation that arrives as a plain WebSocket close no longer erases local data on the web (the frame is outside V3's cryptography). Stricter than the Apple client; an authenticated revocation notice is a wire decision for the owner.
- 2026-11-17: A jump to a row taller than the uncovered viewport puts the row's top at the top instead of centering it.
- 2026-11-17: The composer's own clipboard format is honored only when this document wrote that exact payload; a web page could otherwise plant a mention pointing at any user.
- 2026-11-17: Every package under `web/packages` except `client` declares `"sideEffects": false`. Without it, anything reachable through a package's index landed in the initial chunks even when only a deferred chunk used it; the initial JavaScript went from 249 KB to 206 KB gzip. A module in those packages must not rely on being imported for an effect.
- 2026-11-17: Content policy: `trusted-types default` became `trusted-types inline-script-url`, one named policy that returns same-origin script URLs only, used for the core worker and the service worker. No default policy.
- 2026-12-06: Content policy: a second named Trusted Types policy, `inline-template`, handed to Solid with `setTrustedTypesPolicy` before the first render (`src/app/trusted-templates.ts`). Solid builds every JSX template through `innerHTML`; without it the production build threw at boot in Chromium and rendered nothing (the 0.1 alpha on alpha.inline.chat). Still no `default` policy. `tooling/production-boot.ts` boots the production build under the real headers in CI.
- 2026-11-17: The web replica's SQLite schema went from version 2 to 5: history coverage (3), models for members, participants, user groups, folders and user settings (4), the message search index (5). Client-side only; forward migrations.
- 2026-11-17: The appearance pre-paint script is a small same-origin classic script in `<head>` (`appearance-boot.js`), because the content policy forbids inline scripts.
- 2026-11-17: The boot snapshot is discarded when the build changes (row shapes change between builds without a version bump): one cold start per deploy.
- 2026-11-17: SQLite WASM raised to 3.54.1; one storage pool per account, installed so that a failed installation keeps the files and can be retried. The earlier setup could delete every account's replica during a tab takeover.
- 2026-11-17: `composer` and `timeline` are their own packages instead of directories inside `view`. They were built in parallel; fold them in later only if it helps.
- 2026-11-16: React view rules loosened from "JSX and prop reads only" to three bans (effects, Suspense, heavy context or state). Owner's request.
- 2026-11-16: Solid 2 set as the target view framework; React interim. Owner's preference.
- 2026-11-16: TanStack Router removed in favor of our own navigation. Framework-bound, and panes need custom navigation.
- 2026-11-16: Base UI dropped in favor of our own UI kit. Owner wants our own UI module.
- 2026-11-16: IndexedDB replica store removed; SQLite is the only persistence.
