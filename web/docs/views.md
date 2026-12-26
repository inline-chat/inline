# Views

Solid 2 is neither Solid 1 nor React; `node_modules/solid-js/CHEATSHEET.md` is the quick reference. A component function runs once. A JSX expression that reads a signal runs again when that signal changes, and nothing else does.

## State

State lives in `signal`s, view models and controllers (`packages/reactive`, `packages/view`, each feature's folder). A view reads `signal.get()` where it shows the value. `createSignal` is fine for a hover or a disclosure nobody else cares about.

- `signal`, `computed`, `effect`, `batch` come from `@inline/reactive`. They wrap `alien-signals`, not Solid's signals: Solid shows a write only after a microtask, and a message you send must be readable in the same task.
- A computed is pure. Writing a signal in one throws.
- Whoever creates an `effect` or a model disposes it.
- Lists are signals of IDs; each row reads its own data by ID. So one changed message redraws one row.
- `createModel(() => new X())` lives as long as the component and reads its props once. `createDerivedModel` builds it again when a prop it read changes.
- `ref={attach(controller.part)}` hands an element to a controller. `attachCurrent(() => ...)` when the controller can change while the element stays.
- `<Contained>` keeps a thrown error inside one row or pane. Without it, one error stops every update on the page.

## Things that go wrong silently

- Destructured props, and a signal or prop read into a constant in a component body, a `<For>` or a `<Show>` callback: never updates. Development logs `STRICT_READ_UNTRACKED`.
- An early `return` in a component. Use `<Show>` or `<Switch>`.
- `.map` in JSX rebuilds every row. Use `<For>`.
- A `<Show>`'s function child gets an accessor, or a value if the `<Show>` is `keyed`.
- ARIA states are strings: `aria-selected={x ? "true" : "false"}`. A boolean becomes the attribute's presence.
- `onChange` is the native commit event; text inputs use `onInput`. `onFocus` and `onBlur` do not bubble, `onFocusIn` and `onFocusOut` do.

## Styles

- StyleX with tokens from `packages/ui/src/tokens`. `{...stylex.attrs(a, b && c)}` for plain arguments, `{...sx(...)}` when one calls a function.
- Colors, fonts and `color-scheme` never go in `src/app/global.css`: unlayered CSS beats StyleX, and it once undid people's choice of dark mode.
- Write a hover as `":hover"`; the build puts it behind `(hover: hover)`, or a tapped row would stay lit on a phone.
- Logical properties, and `dir="auto"` on what people write.
- No `<style>` tags or style attributes in markup: the content policy blocks them. A StyleX dynamic style or a CSS variable set from code is fine.

## The UI kit

`packages/ui`. Menus, dialogs, listboxes and tabs have a controller that owns focus, keyboard and Escape, tested without a browser, and a view that draws it. They sit in the top layer (Popover API, `<dialog>`). `bun run dev` and `/lab-ui.html` shows them all.

What people expect of a desktop app: everything works from the keyboard, focus returns where it was when a menu or dialog closes, anything with actions has a context menu, text in messages can be selected, motion is short and respects `prefers-reduced-motion`.

`solid-js`, `@solidjs/web` and StyleX are pinned. After an upgrade run every check, `check:browser` included.
