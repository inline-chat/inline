# Reactivity

The `reactive` package decides what re-renders and when. Read this before writing a view model, binding a view to data, or touching the view store.

## Goals

- A change to one message re-renders one row. A change to list membership re-renders no rows.
- No frame shows mixed revisions.
- First-frame reads are synchronous.
- Nothing here depends on a view framework, except the binding entry.

## Primitives

`signal`, `computed`, `effect`, `batch`, `untracked`, exported from `reactive` under our own names. Callers never import the underlying library.

The first implementation wraps `alien-signals`. Its own exports differ from ours (it has `startBatch` and `endBatch` rather than `batch`, and no `untracked`), which is one reason for the wrapper. A contract test suite pins the behavior we rely on: glitch-free reads, lazy computeds, batching, disposal. Because the API and the tests are ours, the implementation can be swapped.

It stays on `alien-signals` with Solid 2 views. Pointing `reactive` at Solid's own core (`@solidjs/signals`) was measured on 1 December 2026 and rejected: Solid defers writes until the next microtask or `flush()`, and a pending write is invisible even through `latest()`, so about 120 tests that read their own writes inside a batch failed; flushing every write instead broke "observers never see half a patch". Our sync lane promises that a local echo is readable in the same task, and the contract tests keep that promise.

## View store

The UI-thread projection of what the core has published.

- **Rows** are immutable snapshots keyed by kind and ID. A row gets a signal only when something observes it. An unchanged row keeps its identity, so `===` is a valid "did it change" check.
- **Lists** are one signal of ordered IDs per subscribed query. Lists hold IDs, never rows.
- **Resources** hold per-subscription state such as "has older", "at latest", "loading", and the core's phase and connection state.
- `applyPatch` checks the base revision, installs every row, list and resource of the patch inside one `batch`, then notifies. Observers never see half a patch.
- **Overlay.** Optimistic rows the UI predicted for its own intents, keyed by row and by transaction. Reads see the overlay on top of the revisioned state. `applyPatch` drops an overlay entry in the same batch as the patch that confirms or settles it. See "Local echo" in `architecture.md`.
- The store can export and import a snapshot of chosen subscriptions as plain data. The boot snapshot is built on that.

This shape is what makes the first goal hold: a list view observes IDs, each row view observes its own row, and a row update does not touch the list.

## Scheduling

| Lane | Used for | When it runs |
| --- | --- | --- |
| Sync | Local echo of an intent: send, react, mark read, draft | In the same task as the input event |
| Frame | Patches from the core | Coalesced to the start of the next frame |
| Idle | Prefetch, warming, snapshots | When the main thread is idle |

A burst of patches inside one frame is applied as one batch. Work in the idle lane must be interruptible and must yield to input. `requestIdleCallback` and `scheduler.postTask` are not available in every supported browser, so the scheduler carries its own fallback.

## Derived state

Derived state lives in view models as computeds, not in views: timeline items (sender runs, day separators, the unread divider fixed for the visit), sidebar sections, titles, unread totals, "can send". A computed must be pure and cheap to re-run; anything that scans a large list belongs in the core as part of a query.

## Bindings

The binding entry (`@inline/reactive/solid`) is the only framework-specific part of `reactive`.

- **Reading.** A view reads `signal.get()` in JSX, or in a function or memo called from JSX. That expression re-runs when the signal changes; the component does not. Importing the entry installs this: a `get()` made inside a Solid computation, outside our own effects and computeds, subscribes the computation through one Solid signal per source (a mirror), released a microtask after its last reader is cleaned up. A view that reads a computed is subscribed to the computed, not to what the computed reads. `untracked` and `peek` subscribe nobody.
- `createModel(factory)` creates a view model or controller for the component's lifetime and disposes it, with the effects it created, when the component goes. The factory runs once.
- `createDerivedModel(factory)` does the same, but rebuilds the model when a prop the factory read changes (the old one is disposed). It returns an accessor. Our own signals are not tracked inside the factory, and a prop the parent passes as `x={signal.get()}` is such a read: take it through a `createMemo` outside the factory first (`SidebarView`'s `density`).
- `attach(controller)` is a ref: `<div ref={attach(controller.scroller)} />`. It hands the element over once it is in the document and lets go when its owner is disposed. `attachCurrent(() => controller)` does the same for a controller that can change: the old one lets go and the new one takes the same element. What a controller reads while attaching is not tracked.
- `<Contained fallback={...} retryOn={...}>` keeps an error in its children there instead of letting it stop every update on the page (`views.md`).
- In development the binding also reports a read that freezes: one of our signals read in a component body outside any tracking scope is passed to Solid, which logs `STRICT_READ_UNTRACKED` as for its own signals.

The bridge is tested three ways: unit tests (`src/solid/*.test.tsx`), the same tests in Chrome (`bun run test:chrome` in the package), and a randomized test (`random.test.tsx`) that runs seeded sequences of writes, batches, mounts and unmounts and checks every view against the graph after each step and that nothing leaks.

This is the one place view-framework effects are written (see `views.md`).

Do not read a signal or a prop into a constant at the top of a component and use the constant in JSX: a component body runs once, so the constant never changes. Read it where it is used.

## Boot snapshot

When the page hides, the UI thread saves a small snapshot of the sidebar and the last open window. On the next start it paints from that snapshot synchronously, before the worker, WASM and SQLite are ready, then reconciles with the first patch. The snapshot holds view rows only and is deleted on sign-out.

It has to be readable synchronously at start, which in a browser means `localStorage`; keep it well under the storage limit and treat a missing or unreadable snapshot as normal. The reaction engine provides the export and import; storing it and wiring it into boot is the start-up work in Phase 3.

## Render budget tests

A harness (`@inline/reactive/solid/testing`) counts component runs (`countRender` at the top of a component body) and DOM changes (`mount(...).mutations()`). A component runs once when it is created, so after mount an update should run no component except the ones it creates. These must hold, and run in CI:

- A reaction on one message changes that row's DOM and runs no component.
- Typing in the composer changes no timeline DOM.
- A presence change touches only the elements that show presence.
- Appending a message at the bottom creates the new row and touches nothing above it.

Add a budget test with every list-like or high-frequency surface. A budget that fails is a bug in the data flow, not a number to raise.

## Rules the graph enforces

- A computed is pure. Writing a signal inside one throws `ReactiveRuleError` (the read rethrows it); so does a computed that reads itself, directly or through others, instead of returning a half-built value.
- An effect may write a signal it already read in the same run (consuming a value by clearing it, a state step). It runs again once the write that started it is over, until it settles; effects that never settle are reported once as a cycle and dropped from that round. Writes stay synchronous: the re-run happens before the outer `set` or `batch` returns.
- `onDispose` outside an owner does nothing.

The contract tests (`signals.contract.test.ts`, "ownership" and "rules") pin each of these.

## Rules of thumb

- Read signals as late and as narrowly as possible. Pass an ID down and let the row read its own data.
- Do not copy store data into component state or into another signal. Derive it.
- Do not create effects that write signals in response to other signals when a computed would do.
- Every `effect` and every view model has an owner that disposes it. A leaked subscription to a closed chat is a memory bug.
