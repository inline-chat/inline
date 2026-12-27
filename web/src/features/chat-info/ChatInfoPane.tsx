/**
 * The chat info pane: header, then the kit's Tabs: Participants (threads),
 * Media, Files, Voice, Links (`ChatMediaTab.tsx`) and Settings. Renders a
 * `ChatInfoModel`; every list row reads only its own computed, so one member
 * changing renders one row.
 */

import { attach } from "@inline/reactive/solid"
import { Avatar, Button, ContextMenuArea, Dialog, SegmentedControl, Switch, sx, Tabs, ThreadAvatar } from "@inline/ui/solid"
import { color } from "@inline/ui/tokens/color.stylex"
import { font } from "@inline/ui/tokens/font.stylex"
import { radius } from "@inline/ui/tokens/radius.stylex"
import { size } from "@inline/ui/tokens/size.stylex"
import { space } from "@inline/ui/tokens/space.stylex"
import { avatarPhoto } from "@inline/chat-ui"
import type { RowKey } from "@inline/core-protocol"
import { isComposingEvent } from "@inline/view"
import type { JSX } from "@solidjs/web"
import * as stylex from "@stylexjs/stylex"
import { For, Show, untrack } from "solid-js"
import type { UserID } from "@inline/ids"
import type { AddPeopleModel } from "./add-people"
import { NOTIFICATION_CHOICES, type ChatInfoModel, type ControlId, type NotificationChoice } from "./chat-info-model"
import type { ChatMediaTabId } from "./chat-media-model"
import type { ParticipantAvatar } from "./participants-model"
import { ChatMediaTab } from "./ChatMediaTab"

export function ChatInfoPane(props: {
  model: ChatInfoModel
  /** More settings under the dialog's (rename and delete a thread), from the app. */
  settingsExtra?: JSX.Element
}) {
  const tabs = () => props.model.tabs.get()
  return (
    <section aria-label="Chat info" {...stylex.attrs(styles.pane)}>
      <Header model={props.model} />
      <PersonCard model={props.model} />
      <Show when={tabs().length > 1} fallback={<SettingsPanel model={props.model} extra={props.settingsExtra} />}>
        <Tabs
          wide
          controller={props.model.tabsController}
          tabs={tabs()}
          renderPanel={(id) =>
            id === "participants" ? (
              <ParticipantsPanel model={props.model} />
            ) : id === "settings" ? (
              <SettingsPanel model={props.model} extra={props.settingsExtra} />
            ) : (
              <ChatMediaTab model={props.model} tab={id as ChatMediaTabId} />
            )
          }
        />
      </Show>
    </section>
  )
}

/** Chat info of a chat that is not on the device and could not be had: one the account cannot see. */
export function ChatInfoMissing() {
  return (
    <p role="status" {...stylex.attrs(styles.missing)}>
      This chat isn't available.
    </p>
  )
}

function Header(props: { model: ChatInfoModel }) {
  const header = () => props.model.header.get()
  const person = () => {
    const { avatar } = header()
    return avatar.kind === "user" ? avatar : undefined
  }
  const thread = () => {
    const { avatar } = header()
    return avatar.kind === "chat" ? avatar : undefined
  }
  return (
    <header {...stylex.attrs(styles.header)}>
      <span aria-hidden="true" {...stylex.attrs(styles.avatarWrap)}>
        <Show when={person()} fallback={<ThreadAvatar size={88} emoji={thread()?.emoji} reply={thread()?.reply} />}>
          {(user) => <Avatar name={header().title} seed={user().seed} size="hero" {...avatarPhoto(user())} />}
        </Show>
      </span>
      <h2 dir="auto" {...stylex.attrs(styles.title)}>
        {header().title}
      </h2>
      <p {...stylex.attrs(styles.subtitle)}>
        {header().countPending ? null : [header().kindLabel, header().localTime, header().countText].filter(Boolean).join(" · ")}
      </p>
    </header>
  )
}

/** What a direct chat's person shares: what they say about themselves, their username (a click copies it) and email. */
function PersonCard(props: { model: ChatInfoModel }) {
  const person = () => props.model.header.get().person
  const field = (label: string, value: () => string | undefined) => (
    <>
      <span {...stylex.attrs(styles.fieldLabel)}>{label}</span>
      <span dir="auto" {...stylex.attrs(styles.fieldValue)}>
        {value()}
      </span>
    </>
  )
  return (
    <Show when={person()}>
      <div role="group" aria-label="About" {...stylex.attrs(styles.card)}>
        <div {...stylex.attrs(styles.list)}>
          <Show when={person()?.bio}>
            <div {...stylex.attrs(styles.field, styles.memberLine, styles.fieldText)}>{field("bio", () => person()?.bio)}</div>
          </Show>
          <Show when={person()?.username}>
            {(username) => (
              <button type="button" title="Copy username" onClick={() => props.model.copyUsername?.(username())} {...stylex.attrs(styles.field, styles.memberLine, styles.fieldAction)}>
                {field("username", username)}
              </button>
            )}
          </Show>
          <Show when={person()?.email}>
            {(email) => (
              <a href={`mailto:${encodeURIComponent(email()).replace("%40", "@")}`} title="Write an email" {...stylex.attrs(styles.field, styles.memberLine, styles.fieldAction)}>
                {field("email", email)}
              </a>
            )}
          </Show>
        </div>
      </div>
    </Show>
  )
}

// MARK: Participants

function ParticipantsPanel(props: { model: ChatInfoModel }) {
  const ids = () => props.model.members.ids.get()
  const status = () => props.model.participants.status.get()
  const empty = () => props.model.participants.showEmpty.get() && ids().length === 0
  // The picker takes the row's place while it is open.
  const addRow = () => props.model.members.canAdd.get() && !props.model.addPeople.isOpen.get()
  return (
    <div {...stylex.attrs(styles.panel)}>
      <AddPeople model={props.model.addPeople} />
      <div {...stylex.attrs(styles.card)}>
        <Show when={addRow()}>
          <button
            type="button"
            ref={attach(props.model.addPeopleRow)}
            onClick={() => props.model.addPeople.open()}
            {...stylex.attrs(styles.row, styles.memberRow, styles.addRow)}
          >
            <span aria-hidden="true" {...stylex.attrs(styles.rowAvatar, styles.addIcon)}>
              <AddPersonIcon />
            </span>
            Add People
          </button>
        </Show>
        <Show when={!empty()} fallback={<p {...stylex.attrs(styles.note)}>No one has been added yet.</p>}>
          <ContextMenuArea controller={props.model.participantMenu}>
            <div ref={[attach(props.model.list.root), attach(props.model.memberListPart)]} {...sx(styles.list, addRow() && styles.listAfterAdd)}>
              <For each={ids()}>{(key) => <ParticipantRow model={props.model} id={key} />}</For>
            </div>
          </ContextMenuArea>
        </Show>
      </div>
      <p role="status" {...stylex.attrs(styles.listStatus)}>
        {status() === "loading" ? "Updating…" : status() === "failed" ? "Couldn't refresh the list. Showing what's on this device." : ""}
      </p>
      <MemberActionLine model={props.model} />
      <RemoveDialog model={props.model} />
    </div>
  )
}

function AddPeople(props: { model: AddPeopleModel }) {
  return (
    <Show when={props.model.isOpen.get()}>
      <AddPeopleBody model={props.model} />
    </Show>
  )
}

/** The people picker; `embedded` leaves out Cancel and Add (New Thread uses its own button). */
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
                  {...stylex.attrs(styles.chipRemove, styles.focusRing)}
                >
                  ×
                </button>
              </li>
            )}
          </For>
        </ul>
      </Show>
      <input
        ref={attach(props.embedded ? null : focusOnMount)}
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
        {...stylex.attrs(styles.search, styles.focusRing)}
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
      <Show when={picker().statusText.get()}>{(text) => <p {...stylex.attrs(styles.listStatus)}>{text()}</p>}</Show>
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
  avatar: ParticipantAvatar
}) {
  // A row is keyed by its user: `userId` is fixed for its life.
  const picked = () => props.model.isPicked(props.userId).get()
  return (
    <div
      ref={attach(untrack(() => props.model.listbox.option(props.userId)))}
      aria-selected={picked() ? "true" : "false"}
      {...sx(styles.row, props.model.listbox.isActive(props.userId).get() && styles.rowActive)}
    >
      <span aria-hidden="true" {...stylex.attrs(styles.rowAvatar)}>
        <Avatar name={props.avatar.name} seed={props.avatar.seed} size="regular" src={props.avatar.src} transparent={props.avatar.transparent} />
      </span>
      <span {...stylex.attrs(styles.rowText)}>
        <span dir="auto" {...stylex.attrs(styles.rowTitle)}>
          {props.name}
        </span>
        <Show when={props.username}>
          <span dir="auto" {...stylex.attrs(styles.rowSubtitle)}>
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

/** The participants' action line. One element always, so the live region exists before it speaks. */
function MemberActionLine(props: { model: ChatInfoModel }) {
  const state = () => props.model.members.state.get()
  const tone = () => {
    const kind = state().kind
    return kind === "failed" ? styles.messageError : kind === "uncertain" ? styles.messageWarning : null
  }
  const text = () => {
    const current = state()
    if (current.kind === "idle") return ""
    return current.kind === "pending" || current.kind === "done" ? current.text : `${current.notice.title}. ${current.notice.text}`
  }
  return (
    <p role={state().kind === "failed" ? "alert" : "status"} {...sx(styles.message, tone())}>
      <Show when={state().kind !== "idle"}>
        {text()}{" "}
        <Show when={state().kind !== "pending"}>
          <button type="button" onClick={() => props.model.members.dismiss()} {...stylex.attrs(styles.dismiss, styles.focusRing)}>
            Dismiss
          </button>
        </Show>
      </Show>
    </p>
  )
}

function RemoveDialog(props: { model: ChatInfoModel }) {
  const question = () => props.model.members.question.get()
  return (
    <Dialog
      controller={props.model.removeDialog}
      title={question()?.title ?? "Remove from this thread?"}
      description={question()?.text}
      closeButton={false}
      footer={
        <>
          <Button onClick={() => props.model.members.cancelRemove()}>Cancel</Button>
          <Button variant="destructive" onClick={() => props.model.members.confirmRemove()}>
            {question()?.confirm ?? "Remove"}
          </Button>
        </>
      }
    />
  )
}

function ParticipantRow(props: { model: ChatInfoModel; id: RowKey }) {
  // A row is keyed by its member's key: `id` is fixed for its life.
  const item = () => props.model.participants.member(props.id).get()
  const user = () => {
    const current = item()
    return current?.kind === "user" ? current : undefined
  }
  const detail = () => {
    const current = item()
    if (current?.kind !== "user") return current?.subtitle
    const handle = current.username ? `@${current.username}` : undefined
    return current.bot ? ["Bot", handle].filter(Boolean).join(" · ") : handle
  }
  return (
    <div
      ref={attach(props.model.list.option(props.id))}
      data-participant={props.id}
      {...sx(styles.row, styles.memberRow, styles.memberLine, props.model.list.isActive(props.id).get() && styles.rowActive)}
    >
      <span aria-hidden="true" {...stylex.attrs(styles.rowAvatar)}>
        <Show when={item()}>
          {(current) => (
            <Avatar
              name={current().avatar.name}
              seed={current().avatar.seed}
              size="regular"
              {...(current().avatar.src ? { src: current().avatar.src } : {})}
            />
          )}
        </Show>
      </span>
      <span {...stylex.attrs(styles.rowText)}>
        <span {...stylex.attrs(styles.rowTitleLine)}>
          <span dir="auto" {...stylex.attrs(styles.rowTitle)}>
            {item()?.name ?? ""}
          </span>
          <Show when={user()?.isViewer}>
            <span {...stylex.attrs(styles.you)}>You</span>
          </Show>
        </span>
        <Show when={detail()}>
          <span dir="auto" {...stylex.attrs(styles.rowSubtitle)}>
            {detail()}
          </span>
        </Show>
      </span>
      <Show when={user()?.restricted}>
        <span {...stylex.attrs(styles.role)}>Restricted</span>
      </Show>
      <Show when={user()?.role}>
        {(role) => <span {...sx(styles.role, role() === "owner" ? styles.owner : styles.admin)}>{role() === "owner" ? "Owner" : "Admin"}</span>}
      </Show>
    </div>
  )
}

/** A person with a plus, as the Mac's row (`person.badge.plus`). */
const AddPersonIcon = () => (
  <svg width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" aria-hidden="true">
    <circle cx="8" cy="5.6" r="2.9" />
    <path d="M2.4 15c.3-3 2.6-4.7 5.6-4.7 1 0 1.9.2 2.7.5M13.6 10.8v4.8M11.2 13.2H16" />
  </svg>
)

// MARK: Settings

function SettingsPanel(props: { model: ChatInfoModel; extra?: JSX.Element }) {
  const settings = () => props.model.settings.get()
  return (
    <div {...stylex.attrs(styles.panel, styles.settings)}>
      <SettingRow model={props.model} control="notifications" label="Notifications">
        <SegmentedControl<NotificationChoice>
          label="Notifications"
          options={NOTIFICATION_CHOICES}
          value={settings().notifications}
          onChange={(value) => props.model.setNotifications(value)}
        />
      </SettingRow>
      <Show when={settings().isThread}>
        <SettingRow
          model={props.model}
          control="follow"
          description={
            settings().following
              ? "New messages bring this thread to the sidebar."
              : "Mentions and replies still bring this thread to the sidebar."
          }
        >
          <Switch controller={props.model.followSwitch} label="Follow thread" />
        </SettingRow>
      </Show>
      <SettingRow model={props.model} control="pin">
        <Switch controller={props.model.pinSwitch} label="Pin in sidebar" />
      </SettingRow>
      <SettingRow model={props.model} control="archive">
        <Switch controller={props.model.archiveSwitch} label="Archived" />
      </SettingRow>
      <SettingRow model={props.model} control="unread">
        <Button disabled={!settings().available} busy={settings().unread} onClick={() => props.model.markUnread()}>
          Mark as Unread
        </Button>
      </SettingRow>
      {props.extra}
    </div>
  )
}

function SettingRow(props: { model: ChatInfoModel; control: ControlId; label?: string; description?: string; children: JSX.Element }) {
  return (
    <div {...stylex.attrs(styles.settingRow)}>
      <Show when={props.label}>
        <span {...stylex.attrs(styles.settingLabel)}>{props.label}</span>
      </Show>
      <div {...stylex.attrs(styles.settingControl)}>{props.children}</div>
      <Show when={props.description}>
        <p {...stylex.attrs(styles.settingDescription)}>{props.description}</p>
      </Show>
      <ControlMessage model={props.model} control={props.control} />
    </div>
  )
}

/** A control's outcome line. One element always, so the live region exists before it speaks. */
function ControlMessage(props: { model: ChatInfoModel; control: ControlId }) {
  const state = () => props.model.control(props.control).get()
  const quiet = () => state().kind === "idle" || state().kind === "pending"
  const tone = () => {
    const kind = state().kind
    return kind === "failed" ? styles.messageError : kind === "uncertain" ? styles.messageWarning : null
  }
  const text = () => {
    const current = state()
    if (current.kind === "idle" || current.kind === "pending") return ""
    return current.kind === "waiting" ? current.text : `${current.notice.title}. ${current.notice.text}`
  }
  return (
    <p role={state().kind === "failed" ? "alert" : "status"} {...sx(styles.message, tone())}>
      <Show when={!quiet()}>
        {text()}{" "}
        <button type="button" onClick={() => props.model.dismiss(props.control)} {...stylex.attrs(styles.dismiss, styles.focusRing)}>
          Dismiss
        </button>
      </Show>
    </p>
  )
}

const styles = stylex.create({
  pane: {
    display: "flex",
    flexDirection: "column",
    gap: space.xxl,
    boxSizing: "border-box",
    inlineSize: "100%",
    // The Mac's column: 640 and 20 at each side.
    maxInlineSize: "680px",
    marginInline: "auto",
    paddingBlock: space.xxl,
    paddingInline: space.xxl,
    color: color.label,
    fontFamily: font.familySystem,
    fontSize: font.sizeBody,
    lineHeight: font.lineHeightBody,
  },
  header: { display: "flex", flexDirection: "column", alignItems: "center", gap: space.sm, textAlign: "center" },
  avatarWrap: { display: "inline-flex", marginBlockEnd: space.xs },
  title: {
    margin: 0,
    fontSize: font.sizeTitle2,
    fontWeight: font.weightSemibold,
    maxInlineSize: "100%",
    overflowWrap: "anywhere",
  },
  subtitle: { margin: 0, userSelect: "text", minBlockSize: "1lh", color: color.secondaryLabel, fontSize: font.sizeCallout },
  panel: { display: "flex", flexDirection: "column", gap: space.sm, minInlineSize: 0 },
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
  // In a form it is a field like the others.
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
  note: { margin: 0, paddingBlock: space.huge, textAlign: "center", color: color.secondaryLabel },
  missing: {
    display: "grid",
    placeItems: "center",
    boxSizing: "border-box",
    blockSize: "100%",
    margin: 0,
    padding: space.xxl,
    color: color.secondaryLabel,
    fontFamily: font.familySystem,
    fontSize: font.sizeBody,
  },
  listStatus: { margin: 0, minBlockSize: "1.2em", color: color.secondaryLabel, fontSize: font.sizeCallout },
  // Clipped by its corners, so rows and the focus ring reach the edge.
  card: {
    display: "flex",
    flexDirection: "column",
    overflow: "clip",
    borderRadius: radius.content,
    borderWidth: space.hairline,
    borderStyle: "solid",
    borderColor: color.separator,
    backgroundColor: color.textBackground,
  },
  // Every row draws its line above it: the card's edge cuts the first one off, unless "Add People" is above.
  list: {
    display: "flex",
    flexDirection: "column",
    marginBlockStart: "-1px",
    outline: { default: "none", ":focus-visible": `${size.focusRingWidth} solid ${color.focusRing}` },
    outlineOffset: `calc(-1 * ${size.focusRingWidth})`,
  },
  listAfterAdd: { marginBlockStart: 0 },
  // The Mac's field row: a small caption over the value.
  field: {
    boxSizing: "border-box",
    display: "flex",
    flexDirection: "column",
    alignItems: "stretch",
    gap: "2px",
    inlineSize: "100%",
    paddingInline: space.lg,
    paddingBlock: space.md,
    borderWidth: 0,
    color: color.label,
    fontFamily: "inherit",
    fontSize: "inherit",
    lineHeight: font.lineHeightBody,
    textAlign: "start",
    textDecoration: "none",
  },
  fieldText: { userSelect: "text" },
  fieldAction: {
    cursor: "default",
    backgroundColor: { default: "transparent", ":hover": color.controlHover },
    outline: { default: "none", ":focus-visible": `${size.focusRingWidth} solid ${color.focusRing}` },
    outlineOffset: `calc(-1 * ${size.focusRingWidth})`,
  },
  fieldLabel: { color: color.secondaryLabel, fontSize: font.sizeSubheadline, lineHeight: "13px" },
  fieldValue: { overflowWrap: "anywhere", whiteSpace: "pre-wrap" },
  focusRing: {
    outline: { default: "none", ":focus-visible": `${size.focusRingWidth} solid ${color.focusRing}` },
    outlineOffset: "1px",
  },
  // The Mac's row: 42 with a name and a second line in it.
  row: {
    boxSizing: "border-box",
    display: "flex",
    alignItems: "center",
    gap: space.lg,
    minBlockSize: "42px",
    paddingInline: space.md,
    paddingBlock: space.sm,
    lineHeight: "16px",
    borderRadius: radius.menuItem,
    cursor: "default",
    userSelect: "none",
    // Long lists: rows off screen skip layout and paint.
    contentVisibility: "auto",
    containIntrinsicSize: "auto 42px",
    backgroundColor: { default: "transparent", ":hover": color.controlHover },
  },
  rowActive: {
    backgroundColor: color.unemphasizedSelectedContentBackground,
  },
  memberRow: { paddingInline: space.lg, borderRadius: 0 },
  memberLine: {
    position: "relative",
    "::before": {
      content: '""',
      position: "absolute",
      insetBlockStart: 0,
      insetInlineStart: space.lg,
      insetInlineEnd: 0,
      blockSize: space.hairline,
      backgroundColor: color.separator,
    },
  },
  addRow: {
    inlineSize: "100%",
    borderWidth: 0,
    color: color.label,
    fontFamily: "inherit",
    fontSize: "inherit",
    textAlign: "start",
    outline: { default: "none", ":focus-visible": `${size.focusRingWidth} solid ${color.focusRing}` },
    outlineOffset: `calc(-1 * ${size.focusRingWidth})`,
  },
  addIcon: { alignItems: "center", justifyContent: "center", color: color.accent },
  rowAvatar: { display: "inline-flex", flexShrink: 0, inlineSize: size.avatar, blockSize: size.avatar },
  rowText: { display: "flex", flexDirection: "column", minInlineSize: 0, flexGrow: 1 },
  rowTitleLine: { display: "flex", alignItems: "center", gap: space.sm, minInlineSize: 0 },
  rowTitle: { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", minInlineSize: 0 },
  rowSubtitle: {
    color: color.secondaryLabel,
    fontSize: font.sizeSubheadline,
    lineHeight: "13px",
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
  },
  you: { color: color.secondaryLabel, fontSize: font.sizeSubheadline, fontWeight: font.weightSemibold, flexShrink: 0 },
  role: {
    flexShrink: 0,
    paddingBlock: "1px",
    paddingInline: space.sm,
    borderRadius: radius.small,
    backgroundColor: color.controlTrack,
    color: color.secondaryLabel,
    fontSize: font.sizeFootnote,
    fontWeight: font.weightSemibold,
  },
  // The Mac's purple and green on a tint of themselves, with enough of the label's colour to read at this size.
  owner: { color: `color-mix(in srgb, ${color.purple} 80%, ${color.label})`, backgroundColor: `color-mix(in srgb, ${color.purple} 14%, transparent)` },
  admin: { color: `color-mix(in srgb, ${color.green} 55%, ${color.label})`, backgroundColor: `color-mix(in srgb, ${color.green} 14%, transparent)` },
  settings: { gap: space.xl },
  settingRow: { display: "flex", flexDirection: "column", alignItems: "flex-start", gap: space.xs },
  settingLabel: { fontWeight: font.weightSemibold },
  settingControl: { display: "flex", alignItems: "center", gap: space.md },
  settingDescription: { margin: 0, color: color.secondaryLabel, fontSize: font.sizeCallout },
  message: { margin: 0, fontSize: font.sizeCallout, color: color.secondaryLabel, minBlockSize: 0 },
  messageError: { color: color.red },
  messageWarning: { color: color.orange },
  dismiss: {
    padding: 0,
    borderWidth: 0,
    backgroundColor: "transparent",
    color: color.link,
    fontFamily: "inherit",
    fontSize: "inherit",
    cursor: "pointer",
    textDecoration: "underline",
  },
})
