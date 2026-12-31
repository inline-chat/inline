/** The people picker's view: the search, who was picked, and the list (`add-people.ts`). */

import type { UserID } from "@inline/ids"
import { attach } from "@inline/reactive/solid"
import { Avatar, Button, sx } from "@inline/ui/solid"
import { color } from "@inline/ui/tokens/color.stylex"
import { font } from "@inline/ui/tokens/font.stylex"
import { radius } from "@inline/ui/tokens/radius.stylex"
import { size } from "@inline/ui/tokens/size.stylex"
import { space } from "@inline/ui/tokens/space.stylex"
import { isComposingEvent } from "@inline/view"
import * as stylex from "@stylexjs/stylex"
import { For, Show, untrack } from "solid-js"
import type { AddCandidate, AddPeopleModel } from "./add-people"
import { rows } from "./rows"

/** The people picker; `embedded` leaves out Cancel and Add (New Thread shows it in a popover, and picks as it goes). */
export function AddPeopleBody(props: { model: AddPeopleModel; embedded?: boolean }) {
  const picker = () => props.model
  const query = () => picker().query.get()
  const matches = () => picker().matches.get()
  const picked = () => picker().pickedPeople.get()
  const active = () => picker().listbox.activeId.get()
  return (
    <div role="group" aria-label="Add people" {...stylex.attrs(styles.addPanel, !!props.embedded && styles.addPanelInForm)}>
      <Show when={picked().length > 0}>
        <ul aria-label="Picked" {...stylex.attrs(styles.chips)}>
          <For each={picked()} keyed={(person) => person.userId}>
            {(person) => (
              <li {...stylex.attrs(styles.chip)}>
                <span dir="auto">{person().name}</span>
                <button
                  type="button"
                  aria-label={`Remove ${person().name}`}
                  onClick={() => picker().toggle(person().userId)}
                  {...stylex.attrs(styles.chipRemove, rows.focusRing)}
                >
                  ×
                </button>
              </li>
            )}
          </For>
        </ul>
      </Show>
      <input
        ref={attach(focusOnMount)}
        type="search"
        dir="auto"
        aria-label="Search people"
        placeholder="Search people"
        role="combobox"
        aria-expanded={matches().length > 0 ? "true" : "false"}
        aria-controls={picker().listbox.id}
        aria-activedescendant={active() === null ? undefined : picker().listbox.optionDomId(active()!)}
        value={query()}
        onInput={(event) => picker().setQuery(event.currentTarget.value)}
        onKeyDown={(event) => {
          if (!isComposingEvent(event) && picker().handleKey(event.key)) event.preventDefault()
        }}
        {...stylex.attrs(styles.search, rows.focusRing)}
      />
      <div ref={attach(picker().listbox.passiveRoot)} aria-label="People" aria-multiselectable="true" {...stylex.attrs(styles.addList)}>
        <For each={matches()} keyed={(person) => person.userId}>
          {(person) => (
            <AddPeopleRow
              model={picker()}
              userId={person().userId}
              name={person().name}
              username={person().username}
              avatar={person().avatar}
            />
          )}
        </For>
      </div>
      <Show when={picker().statusText.get()}>{(text) => <p {...stylex.attrs(rows.listStatus)}>{text()}</p>}</Show>
      <Show when={!props.embedded}>
        <div {...stylex.attrs(styles.addActions)}>
          <Button size="small" onClick={() => picker().close()}>
            Cancel
          </Button>
          <Button size="small" variant="primary" disabled={picked().length === 0} onClick={() => picker().submit()}>
            Add
          </Button>
        </div>
      </Show>
    </div>
  )
}

/** Focus the search field when the picker opens (once it is in the document), without scrolling. */
const focusOnMount = (element: HTMLInputElement) => {
  element.focus({ preventScroll: true })
}

function AddPeopleRow(props: {
  model: AddPeopleModel
  userId: UserID
  name: string
  username: string | undefined
  avatar: AddCandidate["avatar"]
}) {
  // A row is keyed by its user: `userId` is fixed for its life.
  const picked = () => props.model.isPicked(props.userId).get()
  return (
    <div
      ref={attach(untrack(() => props.model.listbox.option(props.userId)))}
      aria-selected={picked() ? "true" : "false"}
      {...sx(rows.row, props.model.listbox.isActive(props.userId).get() && rows.rowActive)}
    >
      <span aria-hidden="true" {...stylex.attrs(rows.rowAvatar)}>
        <Avatar name={props.avatar.name} seed={props.avatar.seed} size="regular" src={props.avatar.src} transparent={props.avatar.transparent} />
      </span>
      <span {...stylex.attrs(rows.rowText)}>
        <span dir="auto" {...stylex.attrs(rows.rowTitle)}>
          {props.name}
        </span>
        <Show when={props.username}>
          <span dir="auto" {...stylex.attrs(rows.rowSubtitle)}>
            @{props.username}
          </span>
        </Show>
      </span>
      <Show when={picked()}>
        <span aria-hidden="true" {...stylex.attrs(styles.check)}>
          ✓
        </span>
      </Show>
    </div>
  )
}

const styles = stylex.create({
  addPanel: {
    display: "flex",
    flexDirection: "column",
    gap: space.sm,
    padding: space.md,
    borderRadius: radius.content,
    borderWidth: space.hairline,
    borderStyle: "solid",
    borderColor: color.separator,
    backgroundColor: color.textBackground,
  },
  addPanelInForm: { padding: 0, borderRadius: 0, borderWidth: 0, backgroundColor: "transparent" },
  chips: { display: "flex", flexWrap: "wrap", gap: space.xs, margin: 0, padding: 0, listStyle: "none" },
  chip: {
    display: "inline-flex",
    alignItems: "center",
    gap: space.xs,
    paddingInlineStart: space.sm,
    borderRadius: radius.pill,
    backgroundColor: color.controlTrack,
    fontSize: font.sizeCallout,
  },
  chipRemove: { borderWidth: 0, backgroundColor: "transparent", color: color.secondaryLabel, cursor: "pointer", fontSize: font.sizeBody },
  search: {
    boxSizing: "border-box",
    inlineSize: "100%",
    blockSize: size.control,
    paddingInline: space.md,
    borderRadius: radius.control,
    borderWidth: space.hairline,
    borderStyle: "solid",
    borderColor: color.controlBorder,
    backgroundColor: color.textBackground,
    color: color.label,
    fontFamily: "inherit",
    fontSize: font.sizeBody,
  },
  addList: { display: "flex", flexDirection: "column", maxBlockSize: "280px", overflowY: "auto", outline: "none" },
  addActions: { display: "flex", justifyContent: "flex-end", gap: space.sm },
  check: { color: color.accent, flexShrink: 0 },
})
