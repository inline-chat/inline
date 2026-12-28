/**
 * What the sidebar shows, at its top as on the Mac: Home, with every chat,
 * or one space with its own. The menu has the spaces; in a space, a house
 * beside it goes back Home, with a dot while a chat elsewhere is waiting.
 */

import { rowKey, type SpaceRow } from "@inline/core-protocol"
import { computed, effect, untracked, type ReadSignal } from "@inline/reactive"
import { createModel } from "@inline/reactive/solid"
import { avatarLetter, ContextMenuController, type MenuEntry } from "@inline/ui"
import { keepFocus, MenuContent, shownPhoto } from "@inline/ui/solid"
import { color } from "@inline/ui/tokens/color.stylex"
import { font } from "@inline/ui/tokens/font.stylex"
import { radius } from "@inline/ui/tokens/radius.stylex"
import type { AccountSession } from "@inline/view/features"
import * as stylex from "@stylexjs/stylex"
import { Show } from "solid-js"
import { HomeIcon } from "./icons"

/** A space's name without the emoji it starts with, which its picture shows (Mac `Space.displayName`). */
export const spaceTitle = (name: string): string =>
  name
    .trim()
    .replace(/^\p{Extended_Pictographic}[\p{Extended_Pictographic}\p{Emoji_Modifier}\u{FE0F}\u{200D}]*\s*/u, "") || "Untitled Space"

export class SpacePickerModel {
  readonly menu: ContextMenuController
  /** The space shown; undefined at Home. */
  readonly space: ReadSignal<SpaceRow | undefined>
  readonly #stop: (() => void)[] = []

  constructor(session: AccountSession) {
    const { sidebar, client, workspace } = session
    const { store } = client
    const handle = client.subscribe({ kind: "spaces" })
    const answered = store.answered(handle.sub)
    const spaces = computed(() => handle.list.get().flatMap((key) => (store.rowByKey(key).get() as SpaceRow | undefined) ?? []))
    this.space = computed(() => {
      const id = sidebar.space.get()
      return id === undefined ? undefined : (store.rowByKey(rowKey("space", id)).get() as SpaceRow | undefined)
    })
    this.menu = new ContextMenuController({
      label: "Switch Space",
      items: () => {
        const current = sidebar.space.get()
        const shown = this.space.get()
        const list = spaces.get()
        const entries: MenuEntry[] = []
        if (shown) {
          const open = (page: "settings" | "members") => void workspace.open({ kind: "space", spaceId: shown.id, page })
          entries.push(
            { type: "label", id: "manage", label: `Manage ${spaceTitle(shown.name)}` },
            { type: "item", id: "settings", label: "Settings", onSelect: () => open("settings") },
            { type: "item", id: "members", label: "Members", onSelect: () => open("members") },
            { type: "separator", id: "manage-end" },
          )
        }
        if (list.length > 0) {
          entries.push(
            { type: "label", id: "spaces", label: "Spaces" },
            ...list.map((space) => ({
              type: "radio" as const,
              id: `space-${space.id}`,
              label: spaceTitle(space.name),
              checked: space.id === current,
              onSelect: () => sidebar.setSpace(space.id),
            })),
            { type: "separator", id: "spaces-end" },
          )
        }
        entries.push({ type: "item", id: "create", label: "Create or Join a Space", onSelect: () => void workspace.open({ kind: "createSpace" }) })
        return entries
      },
    })
    this.#stop.push(
      // A space that was left or deleted has nothing to show. Not while the account's first chats
      // are still on their way: its spaces are not here then either.
      effect(() => {
        const id = sidebar.space.get()
        const core = session.coreResource.get()
        if (id === undefined || core?.phase !== "ready" || core.firstLoad || !answered.get()) return
        if (!spaces.get().some((space) => space.id === id)) untracked(() => sidebar.setSpace(undefined))
      }),
      () => this.menu.dispose(),
      () => handle.unsubscribe(),
    )
  }

  dispose(): void {
    for (const stop of this.#stop.splice(0)) stop()
  }
}

export function SpacePicker(props: { session: AccountSession }) {
  // The session is the column's for its life (one per `Shell`).
  const model = createModel(() => new SpacePickerModel(props.session))
  const inSpace = () => props.session.sidebar.space.get() !== undefined
  return (
    <div {...stylex.attrs(styles.bar)}>
      <Show when={inSpace()}>
        <button
          type="button"
          title="Home"
          aria-label={props.session.unreadElsewhere.get() ? "Home, unread chats" : "Home"}
          onMouseDown={keepFocus}
          onClick={() => props.session.sidebar.setSpace(undefined)}
          {...stylex.attrs(styles.button, styles.home)}
        >
          <HomeIcon />
          <Show when={props.session.unreadElsewhere.get()}>
            <span aria-hidden="true" {...stylex.attrs(styles.dot)} />
          </Show>
        </button>
        <span aria-hidden="true" {...stylex.attrs(styles.divider)} />
      </Show>
      <button
        type="button"
        title="Switch Space"
        aria-haspopup="menu"
        onMouseDown={keepFocus}
        onClick={(event) => model.menu.toggleFrom(event.currentTarget, { keyboard: event.detail === 0 })}
        {...stylex.attrs(styles.button, styles.picker)}
      >
        <Show when={inSpace()} fallback={<HomeIcon />}>
          <SpacePicture space={model.space.get()} />
        </Show>
        <span dir="auto" {...stylex.attrs(styles.name)}>
          {inSpace() ? spaceTitle(model.space.get()?.name ?? "Space") : "Home"}
        </span>
      </button>
      <MenuContent menu={model.menu.menu} />
    </div>
  )
}

/** Mac `SpaceAvatar`: the space's photo, or its first letter or emoji, in a square a third round. */
function SpacePicture(props: { space: SpaceRow | undefined }) {
  const { photo, missing } = shownPhoto(() => props.space?.photoUrl)
  return (
    <span aria-hidden="true" {...stylex.attrs(styles.picture)}>
      <Show when={photo()} fallback={avatarLetter(props.space?.name ?? "")}>
        {(src) => <img src={src()} alt="" draggable="false" decoding="async" onError={() => missing(src())} {...stylex.attrs(styles.photo)} />}
      </Show>
    </span>
  )
}

const TOUCH = "@media (pointer: coarse)"

const styles = stylex.create({
  // Icons and names line up with the rows' below.
  bar: {
    display: "flex",
    alignItems: "center",
    gap: "2px",
    flexShrink: 0,
    paddingInlineStart: "13px",
    paddingInlineEnd: "8px",
    paddingBlockEnd: "8px",
  },
  button: {
    display: "inline-flex",
    alignItems: "center",
    boxSizing: "border-box",
    blockSize: { default: "30px", [TOUCH]: "44px" },
    paddingBlock: 0,
    paddingInline: "8px",
    borderWidth: 0,
    borderRadius: radius.sidebarItem,
    backgroundColor: { default: "transparent", ":hover": color.controlHover, ":active": color.controlPressed },
    color: color.label,
    fontFamily: font.familySystem,
    fontSize: font.sizeBody,
    cursor: "default",
    userSelect: "none",
    outline: { default: "none", ":focus-visible": `2px solid ${color.focusRing}` },
    outlineOffset: "-2px",
  },
  home: { position: "relative", flexShrink: 0 },
  dot: {
    position: "absolute",
    insetBlockStart: { default: "6px", [TOUCH]: "13px" },
    insetInlineEnd: "6px",
    inlineSize: "6px",
    blockSize: "6px",
    borderRadius: radius.pill,
    backgroundColor: color.prominent,
  },
  divider: { flexShrink: 0, inlineSize: "1px", blockSize: "18px", backgroundColor: color.separator },
  picker: { gap: "10px", minInlineSize: 0 },
  name: { minInlineSize: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" },
  picture: {
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
    inlineSize: "18px",
    blockSize: "18px",
    overflow: "hidden",
    borderRadius: "6px",
    backgroundColor: color.spaceIcon,
    color: color.secondaryLabel,
    fontSize: "10px",
    fontWeight: font.weightSemibold,
    lineHeight: "18px",
  },
  photo: { display: "block", inlineSize: "100%", blockSize: "100%", objectFit: "cover" },
})
