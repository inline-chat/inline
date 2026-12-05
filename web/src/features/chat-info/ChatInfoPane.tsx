/**
 * The chat info pane: header, then the kit's Tabs: Participants (threads),
 * Media, Files, Voice, Links (`ChatMediaTab.tsx`) and Settings. Renders a
 * `ChatInfoModel`; every list row reads only its own computed, so one member
 * changing renders one row.
 */

import { attach } from "@inline/reactive/solid"
import { Avatar, Badge, Button, ContextMenuArea, Dialog, SegmentedControl, Switch, sx, Tabs } from "@inline/ui/solid"
import { color } from "@inline/ui/tokens/color.stylex"
import { font } from "@inline/ui/tokens/font.stylex"
import { radius } from "@inline/ui/tokens/radius.stylex"
import { size } from "@inline/ui/tokens/size.stylex"
import { space } from "@inline/ui/tokens/space.stylex"
import type { RowKey } from "@inline/core-protocol"
import type { JSX } from "@solidjs/web"
import * as stylex from "@stylexjs/stylex"
import { For, Show } from "solid-js"
import type { UserID } from "@inline/ids"
import type { AddPeopleModel } from "./add-people"
import { NOTIFICATION_CHOICES, type ChatInfoModel, type ControlId, type NotificationChoice } from "./chat-info-model"
import type { ChatMediaTabId } from "./chat-media-model"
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
      <Show when={tabs().length > 1} fallback={<SettingsPanel model={props.model} extra={props.settingsExtra} />}>
        <Tabs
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

function Header(props: { model: ChatInfoModel }) {
  const header = () => props.model.header.get()
  const avatar = () => header().avatar
  const emoji = () => {
    const current = avatar()
    return current.kind === "chat" ? current.emoji : undefined
  }
  const photo = () => {
    const current = avatar()
    return current.kind === "user" ? current.photoUrl : undefined
  }
  return (
    <header {...stylex.attrs(styles.header)}>
      <Show
        when={emoji()}
        fallback={
          <span aria-hidden="true" {...stylex.attrs(styles.avatarWrap)}>
            <Avatar name={header().title} seed={avatar().seed} size="large" {...(photo() ? { src: photo() } : {})} />
          </span>
        }
      >
        <span aria-hidden="true" {...stylex.attrs(styles.emojiAvatar)}>
          {emoji()}
        </span>
      </Show>
      <h2 dir="auto" {...stylex.attrs(styles.title)}>
        {header().title}
      </h2>
      <p {...stylex.attrs(styles.subtitle)}>
        {header().kindLabel}
        {header().countText ? ` · ${header().countText}` : null}
      </p>
      <ChatIdRow model={props.model} chatId={header().chatIdText} />
    </header>
  )
}

function ChatIdRow(props: { model: ChatInfoModel; chatId: string }) {
  const copyState = () => props.model.copyState.get()
  return (
    <div {...stylex.attrs(styles.idRow)}>
      <span {...stylex.attrs(styles.idLabel)}>Chat ID</span>
      <code {...stylex.attrs(styles.idValue)}>{props.chatId}</code>
      <Show when={props.model.canCopy}>
        <Button size="small" aria-label="Copy chat ID" onClick={() => props.model.copyChatId()}>
          Copy
        </Button>
      </Show>
      <span role="status" {...stylex.attrs(styles.idStatus)}>
        {copyState() === "copied" ? "Copied" : copyState() === "failed" ? "Couldn't copy" : ""}
      </span>
    </div>
  )
}

// MARK: Participants

function ParticipantsPanel(props: { model: ChatInfoModel }) {
  const ids = () => props.model.members.ids.get()
  const status = () => props.model.participants.status.get()
  return (
    <div {...stylex.attrs(styles.panel)}>
      <div {...stylex.attrs(styles.panelBar)}>
        <p role="status" {...stylex.attrs(styles.listStatus)}>
          {status() === "loading" ? "Updating…" : status() === "failed" ? "Couldn't refresh the list. Showing what's on this device." : ""}
        </p>
        <Show when={props.model.members.canAdd.get()}>
          <Button size="small" onClick={() => props.model.addPeople.open()}>
            Add People
          </Button>
        </Show>
      </div>
      <AddPeople model={props.model.addPeople} />
      <Show
        when={!(props.model.participants.showEmpty.get() && ids().length === 0)}
        fallback={<p {...stylex.attrs(styles.note)}>No access grants found in this chat.</p>}
      >
        <ContextMenuArea controller={props.model.participantMenu}>
          <div ref={attach(props.model.list.root)} {...stylex.attrs(styles.list, styles.focusRing)}>
            <For each={ids()}>{(key) => <ParticipantRow model={props.model} id={key} />}</For>
          </div>
        </ContextMenuArea>
      </Show>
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
    <div role="group" aria-label="Add people" {...stylex.attrs(styles.addPanel)}>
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
          if (picker().handleKey(event.key)) event.preventDefault()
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
      <Show when={matches().length === 0}>
        <p {...stylex.attrs(styles.listStatus)}>
          {picker().loading.get()
            ? "Loading people…"
            : query()
              ? "No one matches."
              : picker().searchesServer.get()
                ? "Type a name to find people."
                : "Everyone here is already in this chat."}
        </p>
      </Show>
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
  avatar: { name: string; seed: string; src?: string }
}) {
  // A row is keyed by its user: `userId` is fixed for its life.
  const picked = () => props.model.isPicked(props.userId).get()
  return (
    <div
      ref={attach(props.model.listbox.option(props.userId))}
      aria-selected={picked() ? "true" : "false"}
      {...sx(styles.row, props.model.listbox.isActive(props.userId).get() && styles.rowActive)}
    >
      <span aria-hidden="true" {...stylex.attrs(styles.rowAvatar)}>
        <Avatar name={props.avatar.name} seed={props.avatar.seed} size="regular" {...(props.avatar.src ? { src: props.avatar.src } : {})} />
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
      title={question()?.title ?? "Remove participant?"}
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
  const group = () => {
    const current = item()
    return current?.kind === "group" ? current : undefined
  }
  return (
    <div
      ref={attach(props.model.list.option(props.id))}
      data-participant={props.id}
      {...sx(styles.row, props.model.list.isActive(props.id).get() && styles.rowActive)}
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
          <Show when={user()?.role}>{(role) => <Badge>{role() === "owner" ? "Owner" : "Admin"}</Badge>}</Show>
          <Show when={user()?.restricted}>
            <Badge>Restricted</Badge>
          </Show>
          <Show when={user()?.bot}>
            <Badge tone="warning">Bot</Badge>
          </Show>
        </span>
        <Show
          when={group()}
          fallback={
            <Show when={user()?.username}>
              <span dir="auto" {...stylex.attrs(styles.rowSubtitle)}>
                @{user()?.username}
              </span>
            </Show>
          }
        >
          {(current) => (
            <span dir="auto" {...stylex.attrs(styles.rowSubtitle)}>
              {current().subtitle}
            </span>
          )}
        </Show>
      </span>
    </div>
  )
}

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
        <Button disabled={!settings().available || settings().unread} onClick={() => props.model.markUnread()}>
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
    gap: space.xxxl,
    boxSizing: "border-box",
    inlineSize: "100%",
    maxInlineSize: "560px",
    marginInline: "auto",
    paddingBlock: space.xxxl,
    paddingInline: space.xl,
    color: color.label,
    fontFamily: font.familySystem,
    fontSize: font.sizeBody,
    lineHeight: font.lineHeightBody,
  },
  header: { display: "flex", flexDirection: "column", alignItems: "center", gap: space.sm, textAlign: "center" },
  avatarWrap: { display: "inline-flex" },
  emojiAvatar: {
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    inlineSize: "80px",
    blockSize: "80px",
    borderRadius: radius.pill,
    backgroundColor: color.controlTrack,
    fontSize: "44px",
    lineHeight: 1,
  },
  title: {
    margin: 0,
    fontSize: font.sizeTitle3,
    fontWeight: font.weightSemibold,
    maxInlineSize: "100%",
    overflowWrap: "anywhere",
  },
  subtitle: { margin: 0, color: color.secondaryLabel, fontSize: font.sizeCallout },
  idRow: { display: "flex", alignItems: "center", gap: space.md, flexWrap: "wrap", justifyContent: "center", marginBlockStart: space.xs },
  idLabel: { color: color.secondaryLabel, fontSize: font.sizeCallout },
  idValue: { fontFamily: font.familyMono, color: color.secondaryLabel, userSelect: "all" },
  idStatus: { minInlineSize: "6em", textAlign: "start", color: color.secondaryLabel, fontSize: font.sizeCallout },
  panel: { display: "flex", flexDirection: "column", gap: space.sm, minInlineSize: 0 },
  panelBar: { display: "flex", alignItems: "center", justifyContent: "space-between", gap: space.md },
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
    paddingBlock: space.sm,
    paddingInline: space.md,
    borderRadius: radius.control,
    borderWidth: space.hairline,
    borderStyle: "solid",
    borderColor: color.separator,
    backgroundColor: color.windowBackground,
    color: color.label,
    fontFamily: "inherit",
    fontSize: font.sizeBody,
  },
  addList: { display: "flex", flexDirection: "column", maxBlockSize: "280px", overflowY: "auto", outline: "none" },
  addActions: { display: "flex", justifyContent: "flex-end", gap: space.sm },
  check: { color: color.accent, flexShrink: 0 },
  note: { margin: 0, paddingBlock: space.huge, textAlign: "center", color: color.secondaryLabel },
  listStatus: { margin: 0, minBlockSize: "1.2em", color: color.secondaryLabel, fontSize: font.sizeCallout },
  list: {
    display: "flex",
    flexDirection: "column",
    padding: space.xs,
    borderRadius: radius.content,
    borderWidth: space.hairline,
    borderStyle: "solid",
    borderColor: color.separator,
    backgroundColor: color.textBackground,
  },
  focusRing: {
    outline: { default: "none", ":focus-visible": `${size.focusRingWidth} solid ${color.focusRing}` },
    outlineOffset: "1px",
  },
  row: {
    display: "flex",
    alignItems: "center",
    gap: space.lg,
    minBlockSize: "44px",
    paddingInline: space.md,
    paddingBlock: space.sm,
    borderRadius: radius.menuItem,
    cursor: "default",
    userSelect: "none",
    // Long lists: rows off screen skip layout and paint.
    contentVisibility: "auto",
    containIntrinsicSize: "auto 44px",
    backgroundColor: { default: "transparent", ":hover": color.controlHover },
  },
  rowActive: {
    backgroundColor: color.unemphasizedSelectedContentBackground,
  },
  rowAvatar: { display: "inline-flex", flexShrink: 0, inlineSize: size.avatar, blockSize: size.avatar },
  rowText: { display: "flex", flexDirection: "column", minInlineSize: 0, flexGrow: 1 },
  rowTitleLine: { display: "flex", alignItems: "center", gap: space.sm, minInlineSize: 0 },
  rowTitle: { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", minInlineSize: 0 },
  rowSubtitle: {
    color: color.secondaryLabel,
    fontSize: font.sizeCallout,
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
  },
  you: { color: color.secondaryLabel, fontSize: font.sizeCallout, fontWeight: font.weightSemibold, flexShrink: 0 },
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
