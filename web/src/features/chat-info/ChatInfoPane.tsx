/**
 * The chat info pane: header, its row of buttons, what a person shares or
 * where a thread lives, then the kit's Tabs: Participants (threads), Threads,
 * Media, Files, Voice, Links (`ChatMediaTab.tsx`) and a thread's Edit. Renders a
 * `ChatInfoModel`; every list row reads only its own computed, so one member
 * changing renders one row.
 */

import { attach } from "@inline/reactive/solid"
import { Avatar, Button, ContextMenuArea, Dialog, sx, Tabs, ThreadAvatar, ChevronIcon, ReplyThreadIcon } from "@inline/ui/solid"
import { color } from "@inline/ui/tokens/color.stylex"
import { font } from "@inline/ui/tokens/font.stylex"
import { size } from "@inline/ui/tokens/size.stylex"
import { space } from "@inline/ui/tokens/space.stylex"
import { avatarPhoto } from "@inline/chat-ui"
import type { RowKey } from "@inline/core-protocol"
import type { JSX } from "@solidjs/web"
import * as stylex from "@stylexjs/stylex"
import { For, Show } from "solid-js"
import type { AddPeopleModel } from "./add-people"
import { AddPeopleBody } from "./AddPeople"
import type { ChatInfoModel, ControlId } from "./chat-info-model"
import type { ChatMediaTabId } from "./chat-media-model"
import { ChatMediaTab } from "./ChatMediaTab"
import { InfoActions } from "./InfoActions"
import { AddPersonIcon, InfoHeader, InfoLine, InfoPage, MemberTag, PersonCard } from "./InfoParts"
import { rows } from "./rows"
import { tabIcons } from "./tab-icons"
import { ThreadsTab } from "./ThreadsTab"
import { SpacePicture, spaceTitle } from "../../app/SpacePicture"

export function ChatInfoPane(props: {
  model: ChatInfoModel
  /** A thread's Edit tab, from the app: its name, icon, place, and deleting it. */
  edit?: JSX.Element
}) {
  return (
    <InfoPage label="Chat info">
      <div {...stylex.attrs(styles.top)}>
        <Header model={props.model} />
        <InfoActions actions={props.model.actions.get()} onAction={(id) => props.model.runAction(id)} notificationMenu={props.model.notificationMenu} />
        <ControlMessage model={props.model} control="notifications" />
        <ControlMessage model={props.model} control="follow" />
      </div>
      <PersonCard person={props.model.header.get().person} onCopyUsername={props.model.copyUsername} />
      <PlaceCard model={props.model} />
      <Tabs
        wide
        controller={props.model.tabsController}
        tabs={props.model.tabs.get().map((tab) => ({ ...tab, icon: tabIcons[tab.id] }))}
        renderPanel={(id) =>
          id === "participants" ? (
            <ParticipantsPanel model={props.model} />
          ) : id === "threads" ? (
            <ThreadsTab model={props.model} />
          ) : id === "edit" ? (
            <div {...stylex.attrs(styles.panel)}>{props.edit}</div>
          ) : (
            <ChatMediaTab model={props.model} tab={id as ChatMediaTabId} />
          )
        }
      />
    </InfoPage>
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
    <InfoHeader
      picture={
        <Show when={person()} fallback={<ThreadAvatar size={88} emoji={thread()?.emoji} reply={thread()?.reply} />}>
          {(user) => <Avatar name={header().title} seed={user().seed} size="hero" {...avatarPhoto(user())} />}
        </Show>
      }
      title={header().title}
      subtitle={header().countPending ? "" : [header().kindLabel, header().localTime, header().countText].filter(Boolean).join(" · ")}
    >
      <Show when={header().autoDelete}>{(text) => <InfoLine>{text()}</InfoLine>}</Show>
    </InfoHeader>
  )
}

/** Where a thread lives: its space, and the chat it was started from. */
function PlaceCard(props: { model: ChatInfoModel }) {
  const row = (line: { title: () => string; detail: () => string; help: () => string; icon: () => JSX.Element; open: () => void }) => (
    <button type="button" title={line.help()} onClick={() => line.open()} {...stylex.attrs(rows.row, rows.wide, rows.action, rows.line)}>
      <span aria-hidden="true" {...stylex.attrs(styles.placeIcon)}>
        {line.icon()}
      </span>
      <span {...stylex.attrs(rows.rowText)}>
        <span dir="auto" {...stylex.attrs(rows.rowTitle)}>
          {line.title()}
        </span>
        <span {...stylex.attrs(rows.rowSubtitle)}>{line.detail()}</span>
      </span>
      <ChevronIcon size={12} style={styles.chevron} />
    </button>
  )
  return (
    <Show when={props.model.place.get()}>
      {(place) => (
        <div role="group" aria-label="Place" {...stylex.attrs(rows.card)}>
          <div {...stylex.attrs(rows.cardList)}>
            <Show when={place().space}>
              {(space) =>
                row({
                  title: () => spaceTitle(space().name),
                  detail: () => "Space",
                  help: () => "Open this space",
                  icon: () => <SpacePicture space={space()} size={24} />,
                  open: () => props.model.openSpace(space().id),
                })
              }
            </Show>
            <Show when={place().parent}>
              {(parent) =>
                row({
                  title: () => parent().title,
                  detail: () => (parent().messageId ? "Started from a message here" : "Parent thread"),
                  help: () => (parent().messageId ? "Show the message this thread started from" : "Open the parent thread"),
                  icon: () => <ReplyThreadIcon size={16} />,
                  open: () => props.model.openParent(),
                })
              }
            </Show>
          </div>
        </div>
      )}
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
      <div {...stylex.attrs(rows.card)}>
        <Show when={addRow()}>
          <button
            type="button"
            ref={attach(props.model.addPeopleRow)}
            onClick={() => props.model.addPeople.open()}
            {...stylex.attrs(rows.row, rows.wide, rows.action)}
          >
            <span aria-hidden="true" {...stylex.attrs(rows.rowAvatar, rows.actionIcon)}>
              <AddPersonIcon />
            </span>
            Add People
          </button>
        </Show>
        <Show when={!empty()} fallback={<p {...stylex.attrs(styles.note)}>No one has been added yet.</p>}>
          <ContextMenuArea controller={props.model.participantMenu}>
            <div ref={[attach(props.model.list.root), attach(props.model.memberListPart)]} {...sx(rows.cardList, styles.list, addRow() && styles.listAfterAdd)}>
              <For each={ids()}>{(key) => <ParticipantRow model={props.model} id={key} />}</For>
            </div>
          </ContextMenuArea>
        </Show>
      </div>
      <p role="status" {...stylex.attrs(rows.listStatus)}>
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
          <button type="button" onClick={() => props.model.members.dismiss()} {...stylex.attrs(styles.dismiss, rows.focusRing)}>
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
      {...sx(rows.row, rows.wide, rows.line, props.model.list.isActive(props.id).get() && rows.rowActive)}
    >
      <span aria-hidden="true" {...stylex.attrs(rows.rowAvatar)}>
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
      <span {...stylex.attrs(rows.rowText)}>
        <span {...stylex.attrs(rows.titleLine)}>
          <span dir="auto" {...stylex.attrs(rows.rowTitle)}>
            {item()?.name ?? ""}
          </span>
          <Show when={user()?.isViewer}>
            <span {...stylex.attrs(rows.you)}>You</span>
          </Show>
        </span>
        <Show when={detail()}>
          <span dir="auto" {...stylex.attrs(rows.rowSubtitle)}>
            {detail()}
          </span>
        </Show>
      </span>
      <Show when={user()?.restricted}>
        <MemberTag label="Restricted" />
      </Show>
      <Show when={user()?.role}>
        {(role) => <MemberTag label={role() === "owner" ? "Owner" : "Admin"} />}
      </Show>
    </div>
  )
}

/** What became of a button's press. One element always, so the live region exists before it speaks. */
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
    <p role={state().kind === "failed" ? "alert" : "status"} {...sx(styles.message, styles.outcome, tone())}>
      <Show when={!quiet()}>
        {text()}{" "}
        <button type="button" onClick={() => props.model.dismiss(props.control)} {...stylex.attrs(styles.dismiss, rows.focusRing)}>
          Dismiss
        </button>
      </Show>
    </p>
  )
}

const styles = stylex.create({
  top: { display: "flex", flexDirection: "column" },
  panel: { display: "flex", flexDirection: "column", gap: space.sm, minInlineSize: 0 },
  // In a form it is a field like the others.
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
  list: {
    outline: { default: "none", ":focus-visible": `${size.focusRingWidth} solid ${color.focusRing}` },
    outlineOffset: `calc(-1 * ${size.focusRingWidth})`,
  },
  // "Add People" is above the first row.
  listAfterAdd: { marginBlockStart: 0 },
  placeIcon: { display: "inline-flex", alignItems: "center", justifyContent: "center", flexShrink: 0, inlineSize: "24px", color: color.secondaryLabel },
  chevron: { color: color.tertiaryLabel },
  // Under the buttons: no room of its own until it has something to say.
  outcome: { textAlign: "center", marginBlockStart: { default: space.sm, ":empty": 0 } },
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
