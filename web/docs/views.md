# Views and the UI kit

How view code is written, and how our UI kit is built. Read this before writing a `.tsx` file or a UI primitive.

## Solid 2

Views are Solid 2 (`solid-js` and `@solidjs/web`). Solid 2 is neither Solid 1 nor React, and both priors produce bugs: read `node_modules/solid-js/CHEATSHEET.md` before writing a view. A component function runs once, when it is created. JSX expressions that read a signal re-run when it changes, and only they do. Our state stays in `reactive` signals, view models and controllers; a view reads `signal.get()` where it renders the value (`reactivity.md`, "Bindings").

## Rules for views

Three things are banned in view files, and lint enforces the first two:

1. **No effects.** No `createEffect`, `createRenderEffect`, `createTrackedEffect`, `onSettled` or `onFlush`. Reading data is a `.get()` in JSX. Wiring a DOM element goes through `attach(controller)` from `@inline/reactive/solid`. Anything that reacts to time, the network or other state is a view model's job.
2. **No framework loading.** No `Loading`, `Reveal`, `lazy` or async memos for data or code. Loading states are data: a resource in the view store says whether a window is loading. Code splitting is done with dynamic imports in framework-free code.
3. **No heavy context or component state.** Lint cannot check this; reviewers do.
   - Context is for a few stable services (app services, the region's view model). Never put changing data in context.
   - Component state (`createSignal`) is fine for small things that belong to one view and nobody else cares about: a hover flag, a disclosure that is not restored. If state is shared, persisted, restored after navigation, driven by a keyboard command, or worth a unit test, it belongs on a view model or controller.

Solid-specific rules, each one a bug that otherwise renders stale without an error. Lint (`eslint-plugin-solid` through oxlint) or TypeScript catches the first four:

- Do not destructure props; read `props.x` where it is used. Defaults with `props.x ?? fallback` or `merge`, rest props with `omit`.
- No early returns in a component. Use `<Show>` or `<Switch>`/`<Match>`.
- Lists use `<For>`, not `.map`, and have no `key`. A list of IDs is the cheapest: each row reads its own data.
- ARIA states are strings: `aria-selected={selected ? "true" : "false"}`. A boolean renders as the attribute's presence or absence.
- Do not read a signal or a prop into a constant at the top of a component body, or of a `<For>` or `<Show>` callback, and use the constant in JSX. It never updates. Read it in the JSX, or make it a function.
- In development, reading one of our signals or a prop into a constant in a component body logs `STRICT_READ_UNTRACKED`, as Solid does for its own signals; component tests and `bun run check:browser` fail on any such warning.
- `createModel` reads its factory's props once. A model built from a prop that can change while the component stays (a pane that switches chats) uses `createDerivedModel`, or the parent keys the component (`<Show when={id()} keyed>`).
- An element whose controller can change while it stays uses `attachCurrent(() => ...)`; `attach` hands the element to one controller for its life.
- A `<Show>`'s function child receives an accessor unless the `<Show>` is `keyed`. A child that reads the value once (a controller prop) gets the value from a keyed `<Show>`.
- Event handlers are bound once: decide inside the handler, not in the binding expression.
- Text inputs listen to `onInput`; `onChange` is the native commit event. `onFocus` and `onBlur` do not bubble; a container that tracks focus inside it uses `onFocusIn` and `onFocusOut`.
- Solid stops every update on the page when a computation throws and nothing above it catches it. `Contained` (`@inline/reactive/solid`) is our error boundary, the one use of Solid's `Errored`: around each timeline row, each pane and the app. It costs about 1.5 µs a row (0.3 ms for 200 rows, production build, 2026-12-26). It hands the error to `reportError`, so one listener on the window (`src/app/uncaught.ts`) records every uncaught error for the diagnostics. It is for faults in our code: a load that failed or a missing row is data, and the view shows it as such.
- Solid's own `createSignal` writes are visible after a microtask or `flush()`. State a test or a model reads back synchronously belongs in our `signal`.

Views import only a listed part of Solid's API: control flow, `createSignal`, `createMemo`, `createUniqueId`, `untrack`, `children`, `merge`, `omit`, context, `Dynamic` and types (`inline-solid/solid-api` in `tooling/lint/oxlint-plugin-inline-solid.js`; `render` and `setTrustedTypesPolicy` in entry files only; the second gives Solid's templates their Trusted Types policy before the first render, `src/app/trusted-templates.ts`). A breaking change in a Solid 2.x release then reaches these names, the bindings and the UI kit, not every view. Adding a name to the list needs a reason here.

### Upgrading Solid or StyleX

Pin exact versions. Upgrade on a branch and run `bun run solid-gate` (typecheck, lint, every test suite, then `check:browser`: the binding tests in Chrome including the randomized bridge test, the timeline lab, every page free of errors and warnings, and the check that every dynamic StyleX variable an element sets is one a stylesheet reads). Land it only when the gate passes.

Also:

- No framework-bound router, data, state or form library. Navigation is ours (`view/workspace`). A small Solid-only dependency for a view concern needs a recorded reason in `decisions.md`.
- Keep a view file about rendering. If a view grows logic, move the logic out and unit-test it there.
- Style through StyleX only. Static arguments: `{...stylex.attrs(styles.a, props.compact && styles.b)}`, which StyleX merges at build time. When an argument calls a function (an accessor, a memo, a dynamic style), use `{...sx(...)}` from `@inline/ui/solid`: StyleX's compiler throws on some such calls, and its runtime `attrs` loses dynamic styles. Conditions are booleans (`!!x && styles.y`).
- Each top-level region (sidebar, each pane, command bar, overlay layer) has its own view model.

## The UI kit (`ui`)

We own our UI kit. There is no third-party component kit.

- **Tokens.** Color, type, spacing, radius, motion and layers are StyleX variables. Light and dark use `light-dark()`. Views use tokens, never raw values.
- **Two parts per primitive.** A headless controller owns state, keyboard, focus and ARIA. It is framework-free and unit-tested. A thin view renders it.
- **Built on the platform.** The Popover API and top layer, `<dialog>`, and `inert`. No portals for layering. Positioning is our own small function, because CSS anchor positioning is newer than our browser floor.
- **First set.** Button, IconButton, TextField, Menu and ContextMenu, Popover, Tooltip, Dialog and Sheet, Listbox and Combobox, Tabs, Toggle, ScrollArea, SplitView with resizable panes, Toast, Avatar, Badge, Kbd, Progress.
- **UI lab.** A page that renders every primitive in every state. It is the review surface and the source of visual regression screenshots. A primitive is not done until it is in the lab.

Before building a primitive, read the matching WAI-ARIA Authoring Practices pattern and look at how the Mac app behaves for the same control. Where they disagree on feel, follow the Mac app; where it is about assistive technology, follow the pattern.

## Desktop-grade behavior

These are what separate a desktop app from a web page. Treat each as a requirement.

- Every action is a command in the command registry, with a title, a shortcut per platform and an enabled state. Menus, context menus, the command bar and Electron's native menus all read from it.
- Everything is reachable from the keyboard. Focus is always visible for keyboard users and never for pointer users (`:focus-visible`).
- Focus returns to where it was when a menu, dialog or popover closes.
- Secondary click opens a context menu on anything that has actions. Menus have hover intent and a safe triangle for submenus.
- Lists support range selection with Shift and toggling with the platform modifier.
- Drag and drop works for files into the composer and for anything the Mac app lets you drag.
- Text in messages is selectable, across rows.
- Shortcuts follow the platform: Cmd on Mac, Ctrl elsewhere. Never bind a shortcut the browser or the OS owns.
- No layout shift after first paint. Media reserves its size before it loads.
- Motion is short and can be turned off (`prefers-reduced-motion`).

## Accessibility and locale

- ARIA roles and keyboard behavior follow the APG pattern for each primitive.
- Support `prefers-reduced-motion`, `prefers-contrast` and forced colors.
- Right-to-left works from the start: logical properties only, and `dir="auto"` on user-written text.
- Strings are English for now and kept out of logic, so a translation layer can be added later.

## Styling

- StyleX only. Tokens live in `*.stylex.ts` files: today in `web/src/ui`, imported through the `~/` alias; they move into the `ui` package when it is created, and are then imported from it. StyleX has to be told about any alias it resolves token files through (`vite.config.ts`).
- Write a hover look as plain `":hover"`. The build puts every such rule behind `@media (hover: hover)` (`tooling/hover-rules.ts`), because a touch browser keeps `:hover` on what was tapped last.
- The production build gives StyleX's classes short names, in the stylesheet and the scripts alike (`tooling/short-class-names.ts`): `X2f`, not `x1lliihq`. Development keeps StyleX's. A name differs from build to build, so nothing may store one or look for one.
- No `<style>` injection at runtime and no style attributes in markup strings; the production CSP forbids both. A dynamic value goes through a StyleX dynamic style or a CSS variable set on the element from code, which the policy allows.
- Global CSS is limited to a few document-level rules in `src/app/global.css` that nothing ever overrides (root height, body margin). StyleX output lives in CSS layers, and unlayered CSS always beats layered CSS, so anything themeable declared in `global.css` silently overrides StyleX. This already bit once: an unlayered `color-scheme` on `:root` made a user's choice of dark mode resolve every `light-dark()` token to its light value. Color scheme, fonts, colors and backgrounds go on the root through StyleX and the appearance controller.
- StyleX collects every page's rules into the app's one stylesheet. A separate HTML entry (a lab page) must link that stylesheet itself in a production build; `tooling/vite.labs.config.ts` does this for labs.
