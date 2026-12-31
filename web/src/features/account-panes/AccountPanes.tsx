/**
 * The account panes: Create a Space, an invitation (`/invite/<token>`),
 * a space's members and invitations, and a person's profile. Each pane's
 * logic is in `form-model.ts`; these views read signals and forward input.
 * Form values are read from the form on submit (no controlled inputs), except
 * Create a Space's: those are the session's (`page-forms.ts`).
 *
 * Models: the session is fixed for the signed-in shell's life, and the pane
 * area makes a new pane view per space, user, invite or handle, so those
 * panes build their models once (`createModel`). Thread settings live in
 * chat info, which can move to another chat while it stays, so what they
 * build from the chat follows it (`createDerivedModel`).
 */

import { userAvatarSeed, userDisplayName } from "@inline/chat-ui"
import { rowKey, type ChatRow, type DeviceSession, type MemberRow, type UserRow } from "@inline/core-protocol"
import type { ChatID, SpaceID, UserID } from "@inline/ids"
import { pickFiles, writeClipboardText, type ClipboardDocument, type PickFilesDocument } from "@inline/platform"
import { computed, effect, untracked, type ReadSignal, type Signal } from "@inline/reactive"
import { attach, createDerivedModel, createModel } from "@inline/reactive/solid"
import { ContextMenuController, type MenuEntry } from "@inline/ui"
import { Avatar, Button, ChevronDownIcon, holdWhileBusy, IconButton, MenuContent, sx, TextArea, TextField, ThreadAvatar } from "@inline/ui/solid"
import { color } from "@inline/ui/tokens/color.stylex"
import { font } from "@inline/ui/tokens/font.stylex"
import { radius } from "@inline/ui/tokens/radius.stylex"
import { size } from "@inline/ui/tokens/size.stylex"
import { space } from "@inline/ui/tokens/space.stylex"
import { covered } from "@inline/ui/tokens/viewport.stylex"
import { type Destination, isValidInviteToken } from "@inline/view"
import type { AccountSession } from "@inline/view/features"
import type { JSX } from "@solidjs/web"
import * as stylex from "@stylexjs/stylex"
import { children, createMemo, createSignal, For, Match, Show, Switch } from "solid-js"
import { canDeleteChat } from "../chat/chat-exit"
import type { EmojiServices } from "../emoji"
import { ComposerEmojiPopover } from "../emoji/ComposerEmojiButton"
import { ComposerEmojiPicker } from "../emoji/composer-picker"
import { ChatExitLauncher } from "../chat/ChatExitDialog"
import { ConfirmDialog } from "./ConfirmDialog"
import { KEPT_FORM_ATTRIBUTE } from "../../app/focus"
import { PlusIcon } from "../../app/icons"
import { SpacePicture, spaceTitle } from "../../app/SpacePicture"
import { PeerLocalTime } from "../chat/peer-local-time"
import { InfoActions, type InfoAction } from "../chat-info/InfoActions"
import { AddPersonIcon, InfoHeader, InfoPage, MemberTag, PersonCard } from "../chat-info/InfoParts"
import { personParts } from "../chat-info/person-parts"
import { rows } from "../chat-info/rows"
import { ActionForm, type BotList, Confirmation, type DeviceList, type ProfileDraft, type ProfileField, type ServerList, SpaceGroups, SpaceInvites, type ThreadDraft, ThreadPlacement, UserProfile } from "./form-model"
import { type FormSubmitEvent, InlineForm, InlineForms, submitKeepingFocus } from "./InlineForm"
import type { CreateSpaceForm } from "./page-forms"

type Common = {
  readonly session: AccountSession
  /** Write text to the clipboard. */
  readonly copyText?: (text: string) => void
}

const value = (form: HTMLFormElement, name: string): string => {
  const element = form.elements.namedItem(name)
  return element instanceof HTMLInputElement || element instanceof HTMLSelectElement ? element.value : ""
}

/** For `attach`: focuses the field once it is in the document. */
const focusOnMount = (element: HTMLInputElement) => {
  queueMicrotask(() => element.focus({ preventScroll: true }))
}

/** `title`: only where it says more than the pane's own bar. */
function Page(props: { title?: string; description?: JSX.Element; children: JSX.Element }) {
  return (
    <div {...stylex.attrs(styles.page)}>
      <div {...stylex.attrs(styles.column)}>
        <Show when={props.title}>
          <h1 {...stylex.attrs(styles.title)}>{props.title}</h1>
        </Show>
        <Show when={props.description}>
          <p {...stylex.attrs(styles.description)}>{props.description}</p>
        </Show>
        {props.children}
      </div>
    </div>
  )
}

/** Said in the middle, as chat info does for a chat. */
function Missing(props: { children: string }) {
  return (
    <p role="status" {...stylex.attrs(styles.missing)}>
      {props.children}
    </p>
  )
}

/** The platform's own menu, drawn as the kit's text field (`styles.select` on the select). */
function SelectFrame(props: { children: JSX.Element }) {
  return (
    <span {...stylex.attrs(styles.selectFrame)}>
      {props.children}
      <span aria-hidden="true" {...stylex.attrs(styles.selectArrow)}>
        <ChevronDownIcon size={12} />
      </span>
    </span>
  )
}

function ErrorText(props: { form: ActionForm }) {
  const error = () => props.form.error.get()
  return (
    <p role="alert" aria-live="polite" {...sx(styles.error, !error() && styles.hidden)}>
      {error() ?? ""}
    </p>
  )
}

/** What a server's list says until its rows are here: that it loads, or why it cannot and Try Again. */
function ServerListStatus<T>(props: { list: ServerList<T>; loading: string }) {
  const failed = () => props.list.load.error.get() !== undefined
  return (
    <div {...stylex.attrs(styles.listRow, styles.form)}>
      <Show
        when={failed()}
        fallback={<p {...stylex.attrs(styles.description)}>{props.list.offline.get() ? "You're offline." : props.loading}</p>}
      >
        <ErrorText form={props.list.load} />
        <div {...stylex.attrs(styles.actions, styles.start)}>
          <Button size="small" onClick={() => void props.list.refresh()}>
            Try Again
          </Button>
        </div>
      </Show>
    </div>
  )
}

/** False once the pane is gone: an answer that comes later must not move the user. */
const createPresence = () =>
  createModel(() => {
    const presence = { here: true, dispose: () => void (presence.here = false) }
    return presence
  })

// ---------------------------------------------------------------------------
// Create a space

/** `form` is the session's, so it is here again after the pane was left. */
export function CreateSpacePane(props: Common & { form: CreateSpaceForm }) {
  const presence = createPresence()
  const form = () => props.form.form
  const busy = () => form().busy.get()
  const submit = async (event: FormSubmitEvent) => {
    event.preventDefault()
    const { workspace } = props.session
    const element = event.currentTarget
    const spaceId = await submitKeepingFocus(element, () => props.form.create())
    if (!presence.here || spaceId === undefined) return
    workspace.replace({ kind: "space", spaceId, page: "members" })
  }
  const join = async () => {
    const { workspace } = props.session
    const joined = await props.form.join()
    if (joined && presence.here) workspace.replace(joinedDestination(joined.spaceId))
    return joined
  }
  return (
    <Page description="A space is where your team's threads live. Invite people once it's made.">
      <form onSubmit={(event) => void submit(event)} {...stylex.attrs(styles.form)}>
        <TextField
          ref={attach(focusOnMount)}
          label="Space Name"
          name="name"
          maxlength={100}
          autocomplete="organization"
          busy={busy()}
          value={props.form.name.get()}
          onInput={(event) => {
            props.form.name.set(event.currentTarget.value)
            form().clearError()
          }}
        />
        <ErrorText form={form()} />
        <div {...stylex.attrs(styles.actions)}>
          <Button type="submit" variant="primary" busy={busy()}>
            {busy() ? "Creating…" : "Create Space"}
          </Button>
        </div>
      </form>
      <JoinForm form={props.form.joinForm} onSubmit={join}>
        <h2 {...stylex.attrs(styles.subtitle)}>Have an invite link?</h2>
        <TextField
          label="Invite Link"
          name="link"
          placeholder="https://inline.chat/invite/…"
          autocomplete="off"
          busy={props.form.joinForm.busy.get()}
          value={props.form.link.get()}
          onInput={(event) => {
            props.form.link.set(event.currentTarget.value)
            props.form.joinForm.clearError()
          }}
        />
      </JoinForm>
    </Page>
  )
}

/** Where joining a space leads: the space, or the chats when the answer does not name it. */
const joinedDestination = (spaceId: SpaceID | undefined): Destination =>
  spaceId !== undefined ? { kind: "space", spaceId, page: "members" } : { kind: "empty" }

/** Join Space with its error; `children` (the link's field) comes first on Create a Space. */
function JoinForm(props: { form: ActionForm; onSubmit: () => Promise<unknown>; children?: JSX.Element }) {
  const busy = () => props.form.busy.get()
  // Resolved once: tested and then placed.
  const fields = children(() => props.children)
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault()
        void submitKeepingFocus(event.currentTarget, () => props.onSubmit())
      }}
      {...sx(styles.form, !!fields() && styles.secondaryForm)}
    >
      {fields()}
      <ErrorText form={props.form} />
      <div {...stylex.attrs(styles.actions)}>
        <Button type="submit" variant={fields() ? "secondary" : "primary"} busy={busy()}>
          {busy() ? "Joining…" : "Join Space"}
        </Button>
      </div>
    </form>
  )
}

// ---------------------------------------------------------------------------
// Invitation (`/invite/<token>`)

export function InvitePane(props: Common & { token: string }) {
  const form = createModel(() => new ActionForm(props.session))
  const join = async () => {
    const { workspace } = props.session
    const outcome = await form.run({ kind: "joinSpaceByInvite", token: props.token }, "join the space")
    if (outcome) workspace.replace(joinedDestination(outcome.created?.spaceId))
    return outcome
  }
  return (
    <Show
      when={isValidInviteToken(props.token)}
      // The Mac's words for one the server refuses.
      fallback={<Page description="This invite is invalid, expired, or unavailable.">{null}</Page>}
    >
      <Page title="You're invited" description="Join the space to see its threads and chat with its members.">
        <JoinForm form={form} onSubmit={join} />
      </Page>
    </Show>
  )
}

// ---------------------------------------------------------------------------
// A public space (`/s/<handle>`)

export function JoinPublicSpacePane(props: Common & { handle: string }) {
  const form = createModel(() => new ActionForm(props.session))
  const busy = () => form.busy.get()
  const join = async () => {
    const outcome = await form.run({ kind: "joinPublicSpace", handle: props.handle }, "join the space")
    if (!outcome) return
    const spaceId = outcome.created?.spaceId
    if (spaceId !== undefined) props.session.workspace.replace({ kind: "space", spaceId, page: "members" })
  }
  return (
    <Page title={`Join @${props.handle}`} description="This space is public: join to see its threads and chat with its members.">
      <ErrorText form={form} />
      <div {...stylex.attrs(styles.actions, styles.start)}>
        <Button variant="primary" onClick={() => void join()} busy={busy()}>
          {busy() ? "Joining…" : "Join Space"}
        </Button>
      </div>
    </Page>
  )
}

// ---------------------------------------------------------------------------
// A space: invite link and invitations by email

/** "Owner", "Admin", "Guest" (a member without the space's public threads), or nothing for a member. */
const roleLabel = (member: MemberRow): string =>
  member.role === "owner" ? "Owner" : member.role === "admin" ? "Admin" : member.canAccessPublicChats === false ? "Guest" : ""

const roleOf = (member: MemberRow): "admin" | "member" | "guest" =>
  member.role === "admin" ? "admin" : member.canAccessPublicChats === false ? "guest" : "member"

/** A row's ⋯ button and its menu. `items` gets the button, for an item that opens an alert: the alert gives the focus back to it. */
function ActionsMenu(props: {
  name: string
  busy: boolean
  /** No button for now: what it opened has its place. */
  hidden?: boolean
  /** Gets the button each time it is drawn (`InlineForms.opener`). */
  onDrawn?: (element: HTMLElement) => void
  items: (button: HTMLElement) => readonly MenuEntry[]
}) {
  let button: HTMLElement | undefined
  // Rebuilt when the name (its label) changes, not on every change to the row (a memo); the items are read when the menu opens.
  const name = createMemo(() => props.name)
  const menu = createDerivedModel(() => new ContextMenuController({ label: `${name()} actions`, items: () => (button ? props.items(button) : []) }))
  return (
    <>
      <Show when={!props.hidden}>
        <IconButton
          ref={attach(props.onDrawn)}
          label={`Actions for ${props.name}`}
          icon={<MoreIcon />}
          size="small"
          busy={props.busy}
          aria-haspopup="menu"
          onClick={(event) => {
            button = event.currentTarget
            menu().toggleFrom(button, { keyboard: event.detail === 0 })
          }}
        />
      </Show>
      <Show when={menu()} keyed>
        {(current) => <MenuContent menu={current.menu} />}
      </Show>
    </>
  )
}

/** A member's actions for admins and the owner (Mac Member Management): role, Remove, Block and Remove. */
function MemberMenu(props: {
  member: MemberRow
  name: string
  busy: boolean
  /** A public space lets nobody it removed back in through its link: Block and Remove would be the same. */
  publicSpace: boolean
  setRole: (role: "admin" | "member" | "guest") => void
  remove: (block: boolean) => void
}) {
  const items = (button: HTMLElement): readonly MenuEntry[] => {
    const current = roleOf(props.member)
    const role = (value: "admin" | "member" | "guest", label: string) => ({
      type: "radio" as const,
      id: value,
      label,
      checked: current === value,
      onSelect: () => {
        if (current !== value) props.setRole(value)
      },
    })
    const remove = (block: boolean) => {
      // A mouse press on ⋯ leaves the focus alone, and the closing menu may still have it: the alert gives it back to ⋯.
      button.focus()
      props.remove(block)
    }
    return [
      role("admin", "Admin"),
      role("member", "Member"),
      role("guest", "Guest"),
      { type: "separator", id: "danger" },
      { type: "item", id: "remove", label: "Remove from Space…", destructive: true, onSelect: () => remove(false) },
      ...(props.publicSpace
        ? []
        : [{ type: "item" as const, id: "block", label: "Block and Remove…", destructive: true, onSelect: () => remove(true) }]),
    ]
  }
  return <ActionsMenu name={props.name} busy={props.busy} items={items} />
}

function MoreIcon() {
  return (
    <svg width={14} height={14} viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
      <circle cx="3.5" cy="8" r="1.4" />
      <circle cx="8" cy="8" r="1.4" />
      <circle cx="12.5" cy="8" r="1.4" />
    </svg>
  )
}

type SpaceMemberEntry = { member: MemberRow; user: UserRow | undefined }

/** Member rows are new objects on every change; the member's ID keeps a row's DOM. */
const memberKey = (entry: SpaceMemberEntry) => entry.member.id

export function SpacePane(props: Common & { spaceId: SpaceID }) {
  // The pane area makes a new pane per space.
  const model = createModel(() => new SpaceInvites(props.session, props.spaceId))
  const managing = () => model.memberForm.busy.get()
  const members = () => model.members.get()
  // View-local: Invite People is open.
  const [inviting, setInviting] = createSignal(false)
  const leaving = createModel(() => new Confirmation(props.session))
  // The Mac asks for the word before a space is deleted for everyone.
  const deleting = createModel(() => new Confirmation(props.session, "DELETE"))
  const isOwner = () => members().some(({ member }) => member.userId === props.session.userId && member.role === "owner")
  const canManage = () =>
    members().some(({ member }) => member.userId === props.session.userId && (member.role === "owner" || member.role === "admin"))
  // View-local: whose removal the alert asks about.
  const [removing, setRemoving] = createSignal<{ userId: UserID; name: string; block: boolean } | undefined>(undefined)
  const removal = createModel(() => new Confirmation(props.session))
  const remove = () => {
    const target = removing()
    if (!target) return
    const { spaceId } = props
    void removal.confirm((form) =>
      form.run({ kind: "removeMember", spaceId, userId: target.userId, ...(target.block ? { block: true } : {}) }, "remove them"),
    )
  }
  const leave = async (kind: "leaveSpace" | "deleteSpace") => {
    const { spaceId } = props
    // The panes on this space's chats, found before its chats leave the device.
    const workspace = props.session.workspace
    const store = props.session.client.store
    const affected = workspace.panes.peek().filter((pane) => {
      const destination = pane.entries[pane.index]?.destination
      if (!destination) return false
      if (destination.kind === "space" || destination.kind === "newThread") return destination.spaceId === props.spaceId
      if (!("chatId" in destination)) return false
      const chat = store.peekRow(rowKey("chat", destination.chatId)) as ChatRow | undefined
      return chat?.spaceId === props.spaceId
    })
    const left = await (kind === "deleteSpace" ? deleting : leaving).confirm((form) =>
      form.run({ kind, spaceId }, kind === "deleteSpace" ? "delete the space" : "leave the space"),
    )
    if (left) for (const pane of affected) workspace.replace({ kind: "empty" }, pane.id)
  }
  return (
    <Show
      when={model.space.get()}
      fallback={
        // An old link, or a space the viewer is no longer in.
        <Show when={model.known.get()}>
          <Missing>This space isn't available.</Missing>
        </Show>
      }
    >
      {(space) => (
        <div {...stylex.attrs(styles.page)}>
          <InfoPage label="Space">
            <InfoHeader
              picture={<SpacePicture space={space()} size={88} />}
              title={spaceTitle(space().name)}
              subtitle={model.membersMissing.get() || members().length === 0 ? "" : members().length === 1 ? "1 member" : `${members().length} members`}
            />
            <section aria-label="Members" {...stylex.attrs(styles.form)}>
              <div {...stylex.attrs(rows.card)}>
                {/* The server gives a link and takes invitations from admins only. */}
                <Show when={canManage()}>
                  <button
                    type="button"
                    aria-expanded={inviting() ? "true" : "false"}
                    onClick={() => setInviting((open) => !open)}
                    {...stylex.attrs(rows.row, rows.wide, rows.action)}
                  >
                    <span aria-hidden="true" {...stylex.attrs(rows.rowAvatar, rows.actionIcon)}>
                      <AddPersonIcon />
                    </span>
                    Invite People
                  </button>
                  <Show when={inviting()}>
                    <InvitePeople model={model} copyText={props.copyText} />
                  </Show>
                </Show>
                <Show
                  when={members().length > 0}
                  fallback={
                    <p role="status" {...stylex.attrs(styles.waiting)}>
                      <Show when={model.membersMissing.get()}>
                        {(why) => <span {...stylex.attrs(styles.late)}>{why() === "failed" ? "Couldn't load the members." : "Loading members…"}</span>}
                      </Show>
                    </p>
                  }
                >
                  <ul {...sx(styles.memberList, rows.cardList, canManage() && styles.afterRow)}>
                    <For each={members()} keyed={memberKey}>
                      {(entry) => {
                        const member = () => entry().member
                        const user = () => entry().user
                        const name = () => {
                          const row = user()
                          return row ? userDisplayName(row) : "Member"
                        }
                        const detail = () => {
                          const row = user()
                          const handle = row?.username ? `@${row.username}` : undefined
                          return row?.bot ? ["Bot", handle].filter(Boolean).join(" · ") : handle
                        }
                        return (
                          <li {...stylex.attrs(rows.row, rows.wide, rows.line)}>
                            <button
                              type="button"
                              onClick={() => props.session.workspace.open({ kind: "user", userId: member().userId })}
                              {...stylex.attrs(styles.memberOpen)}
                            >
                              <span aria-hidden="true" {...stylex.attrs(rows.rowAvatar)}>
                                <Avatar name={name()} seed={user() ? userAvatarSeed(user()!) : member().userId} src={user()?.photoUrl} transparent={user()?.photoTransparent} size="regular" />
                              </span>
                              <span {...stylex.attrs(rows.rowText)}>
                                <span {...stylex.attrs(rows.titleLine)}>
                                  <span dir="auto" {...stylex.attrs(rows.rowTitle)}>
                                    {name()}
                                  </span>
                                  <Show when={member().userId === props.session.userId}>
                                    <span {...stylex.attrs(rows.you)}>You</span>
                                  </Show>
                                </span>
                                <Show when={detail()}>
                                  <span dir="auto" {...stylex.attrs(rows.rowSubtitle)}>
                                    {detail()}
                                  </span>
                                </Show>
                              </span>
                              <Show when={roleLabel(member())}>{(label) => <MemberTag label={label()} />}</Show>
                            </button>
                            <Show when={canManage() && member().userId !== props.session.userId && member().role !== "owner"}>
                              <MemberMenu
                                member={member()}
                                name={name()}
                                busy={managing()}
                                publicSpace={space().isPublic === true}
                                setRole={(role) =>
                                  void model.memberForm.run(
                                    { kind: "setMemberRole", spaceId: props.spaceId, userId: member().userId, role },
                                    "change their role",
                                  )
                                }
                                remove={(block) => {
                                  setRemoving({ userId: member().userId, name: name(), block })
                                  removal.ask()
                                }}
                              />
                            </Show>
                          </li>
                        )
                      }}
                    </For>
                  </ul>
                </Show>
              </div>
              <ErrorText form={model.memberForm} />
              <ConfirmDialog
                confirmation={removal}
                title={`Remove ${removing()?.name ?? ""}?`}
                description={
                  removing()?.block || space().isPublic
                    ? "They lose access to this space and won’t be able to rejoin from a link."
                    : "They lose access to this space. They can rejoin with an active invite link."
                }
                action={removing()?.block ? "Block and Remove" : "Remove"}
                busyAction="Removing…"
                onConfirm={remove}
              />
            </section>
            <Show when={members().length > 0}>
            <GroupsSection session={props.session} spaceId={props.spaceId} members={members()} canManage={canManage()} />
            <div {...stylex.attrs(styles.form)}>
              <div {...stylex.attrs(styles.actions, styles.start)}>
                <Button variant="destructive" onClick={() => (isOwner() ? deleting : leaving).ask()}>
                  {isOwner() ? "Delete Space…" : "Leave Space…"}
                </Button>
              </div>
              <ConfirmDialog
                confirmation={leaving}
                title="Leave Space?"
                description={`You will lose access to ${space().name} and its chats.`}
                action="Leave"
                busyAction="Leaving…"
                onConfirm={() => void leave("leaveSpace")}
              />
              <ConfirmDialog
                confirmation={deleting}
                title={`Delete ${space().name}?`}
                description="This permanently deletes the space for every member. This action cannot be undone."
                action="Delete Space"
                busyAction="Deleting…"
                onConfirm={() => void leave("deleteSpace")}
              />
            </div>
            </Show>
          </InfoPage>
        </div>
      )}
    </Show>
  )
}

/** Under Invite People in the members' card: the space's link, asked for as this opens, and an invitation by email. */
function InvitePeople(props: { model: SpaceInvites; copyText?: (text: string) => void }) {
  // Made for its space's page: the model does not change.
  const { model } = props
  createModel(() => {
    if (model.link.peek() === undefined) void model.loadLink()
    return { dispose: () => {} }
  })
  const busy = () => model.form.busy.get()
  const sending = () => model.emailForm.busy.get()
  const submit = async (event: FormSubmitEvent) => {
    event.preventDefault()
    const element = event.currentTarget
    if (await submitKeepingFocus(element, () => model.inviteEmail(value(element, "email")))) element.reset()
  }
  return (
    <div role="group" aria-label="Invite People" {...stylex.attrs(styles.invite)}>
      <div {...stylex.attrs(styles.field)}>
        <span {...stylex.attrs(styles.label)}>Invite Link</span>
        <div {...stylex.attrs(styles.linkRow)}>
          <Show
            when={model.link.get()}
            fallback={
              <>
                <span role="status" {...stylex.attrs(styles.description, styles.linkWaiting)}>
                  {busy() ? "Getting the link…" : model.noLink.get() ? "This space has no invite link." : "No link yet."}
                </span>
                <Button onClick={() => void model.loadLink(model.noLink.peek())} busy={busy()}>
                  {model.noLink.get() ? "Create Link" : "Get Link"}
                </Button>
              </>
            }
          >
            {(link) => (
              <>
                <code dir="ltr" {...stylex.attrs(styles.link)}>
                  {link()}
                </code>
                <Show when={props.copyText}>
                  <Button onClick={() => props.copyText?.(link())}>Copy</Button>
                </Show>
              </>
            )}
          </Show>
        </div>
        <Show when={model.form.error.get()}>
          <ErrorText form={model.form} />
        </Show>
      </div>
      <form onSubmit={(event) => void submit(event)} {...stylex.attrs(styles.field)}>
        <div {...stylex.attrs(styles.emailRow)}>
          <div {...stylex.attrs(styles.emailField)}>
            <TextField
              label="Invite by Email"
              name="email"
              type="email"
              autocomplete="off"
              ref={attach(focusOnMount)}
              readonly={sending()}
              onInput={() => model.emailForm.clearError()}
            />
          </div>
          <Button type="submit" variant="primary" busy={sending()}>
            {sending() ? "Sending…" : "Send Invitation"}
          </Button>
        </div>
        <Show when={model.emailForm.error.get()}>
          <ErrorText form={model.emailForm} />
        </Show>
        <Show when={model.invited.get().length > 0}>
          <p {...stylex.attrs(styles.description)}>Invited: {model.invited.get().join(", ")}</p>
        </Show>
      </form>
    </div>
  )
}

// ---------------------------------------------------------------------------
// A person's profile

/** Of somebody the viewer has no chat with on this device; with one, `onDirectChat` shows its Chat Info in this page's place. */
export function UserPane(props: Common & { userId: UserID; timeZone?: string; onDirectChat: (chatId: ChatID) => void; onChatOpened?: () => void }) {
  const presence = createPresence()
  // The pane area makes a new pane per user.
  const profile = createModel(() => new UserProfile(props.session, props.userId, (chatId) => props.onDirectChat(chatId)))
  const localTime = createModel(() => new PeerLocalTime(profile.user, props.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone))
  const form = createModel(() => new ActionForm(props.session))
  const user = () => profile.user.get()
  const isSelf = () => props.userId === props.session.userId
  const actions = (): readonly InfoAction[] => [{ id: "open", label: form.busy.get() ? "Opening…" : "Message", help: "Open your chat" }]
  const message = async () => {
    const outcome = await form.run({ kind: "openDirectChat", userId: props.userId }, "open the chat")
    const chatId = outcome?.created?.chatId
    if (chatId === undefined || !presence.here) return
    const { onChatOpened } = props
    props.session.workspace.replace({ kind: "chat", chatId })
    onChatOpened?.()
  }
  return (
    <Show when={profile.ready.get()}>
      <Show
        when={user()}
        fallback={
          <Show when={profile.known.get()}>
            <Missing>This person isn't available.</Missing>
          </Show>
        }
      >
        {(user) => (
          <div {...stylex.attrs(styles.page)}>
            <InfoPage label="Profile">
              <div {...stylex.attrs(styles.infoTop)}>
                <InfoHeader
                  picture={<Avatar name={userDisplayName(user())} seed={userAvatarSeed(user())} src={user().photoUrl} transparent={user().photoTransparent} size="hero" />}
                  title={userDisplayName(user())}
                  subtitle={user().bot ? "Bot" : isSelf() ? undefined : localTime.text.get()}
                />
                <Show when={!isSelf()}>
                  <InfoActions actions={actions()} onAction={() => void message()} />
                </Show>
                <Show when={form.error.get()}>
                  <ErrorText form={form} />
                </Show>
              </div>
              <PersonCard person={personParts(user())} onCopyUsername={props.copyText} />
            </InfoPage>
          </div>
        )}
      </Show>
    </Show>
  )
}

// ---------------------------------------------------------------------------
// Signed-in devices (Settings > Active Sessions)

const clientLabel = (clientType: string): string => {
  switch (clientType) {
    case "web":
      return "Web"
    case "macos":
      return "Mac"
    case "ios":
      return "iPhone or iPad"
    case "android":
      return "Android"
    case "windows":
      return "Windows"
    case "linux":
      return "Linux"
    default:
      return clientType
  }
}

const SYSTEMS: Record<string, string> = { macos: "macOS", ios: "iOS", android: "Android", windows: "Windows", linux: "Linux" }

const systemLabel = ({ clientType, osVersion }: DeviceSession): string => {
  const system = SYSTEMS[clientType]
  return system && osVersion ? `${system} ${osVersion}` : clientLabel(clientType)
}

const opened = (list: { shown(): void }) => {
  list.shown()
  return { dispose: () => {} }
}

/** What runs there, then where and when it was last used. */
const deviceDetails = (device: DeviceSession): string[] =>
  [
    [systemLabel(device), device.clientVersion && `Inline ${device.clientVersion}`],
    [
      [device.city, device.country].filter(Boolean).join(", "),
      `Last active ${new Date(device.lastActiveAt * 1000).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })}`,
    ],
  ].map((parts) => parts.filter(Boolean).join(" · "))

function DeviceIcon(props: { clientType: string }) {
  return (
    <svg aria-hidden="true" width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round">
      <Switch
        fallback={
          <>
            <rect x="3.5" y="4" width="13" height="8.5" rx="1.5" />
            <path d="M1.5 15.5h17" />
          </>
        }
      >
        <Match when={props.clientType === "ios" || props.clientType === "android"}>
          <rect x="6" y="2" width="8" height="16" rx="2" />
          <path d="M9 15.5h2" />
        </Match>
        <Match when={props.clientType === "web"}>
          <circle cx="10" cy="10" r="7" />
          <path d="M3 10h14M10 3c2 2 2.8 4.4 2.8 7S12 15 10 17c-2-2-2.8-4.4-2.8-7S8 5 10 3z" />
        </Match>
      </Switch>
    </svg>
  )
}

/** The account's devices but this one, which Settings has above them. */
export function OtherDevices(props: Common & { list: DeviceList }) {
  // Settings has the list for as long as it is open: the page shows at once.
  const { list } = props
  createModel(() => opened(list))
  const signingOut = createModel(() => new Confirmation(props.session))
  // View-local: the device the alert asks about.
  const [asked, setAsked] = createSignal<{ id: string; name: string } | undefined>(undefined)
  return (
    <>
      <Show when={list.others.get()} fallback={<ServerListStatus list={list.list} loading="Loading your other devices…" />}>
        {(devices) => (
          <Show
            when={devices().length > 0}
            fallback={<p {...stylex.attrs(styles.listRow, styles.description)}>You're signed in only here.</p>}
          >
            <ul {...stylex.attrs(styles.memberList, styles.firstRow)}>
              <For each={devices()} keyed={(device) => device.id}>
                {(device) => {
                  const name = () => device().deviceName ?? clientLabel(device().clientType)
                  return (
                    <li {...stylex.attrs(styles.listRow, styles.listItem)}>
                      <span {...stylex.attrs(styles.deviceIcon)}>
                        <DeviceIcon clientType={device().clientType} />
                      </span>
                      <span {...stylex.attrs(styles.listText)}>
                        <span dir="auto">{name()}</span>
                        <For each={deviceDetails(device())}>{(line) => <span {...stylex.attrs(styles.description)}>{line}</span>}</For>
                      </span>
                      <Button
                        onClick={() => {
                          setAsked({ id: device().id, name: name() })
                          signingOut.ask()
                        }}
                      >
                        Sign Out…
                      </Button>
                    </li>
                  )
                }}
              </For>
            </ul>
          </Show>
        )}
      </Show>
      <ConfirmDialog
        confirmation={signingOut}
        title={`Sign Out ${asked()?.name ?? ""}?`}
        description="This signs that device or client out of your account."
        action="Sign Out"
        busyAction="Signing Out…"
        onConfirm={() => {
          const device = asked()
          if (device) void signingOut.confirm((form) => list.signOut(form, device.id))
        }}
      />
    </>
  )
}

// ---------------------------------------------------------------------------
// Thread settings (chat info): rename, emoji, delete

/**
 * `draft`: chat info's, so it is here again after another tab.
 * `renaming`: the thread Rename Thread was picked for. Its title field takes
 * focus, its text selected. `emoji`: the session's, for the icon's picker.
 */
export function ThreadSettings(
  props: Common & {
    chatId: ChatID
    draft: ThreadDraft
    emoji: EmojiServices
    renaming: Signal<ChatID | undefined>
    /** The thread is deleted, and this pane with it: "Chat deleted". */
    onDeleted: (text: string) => void
  },
) {
  const draft = () => props.draft
  const busy = () => draft().form.busy.get()
  // Chat info can move to another chat while this stays: a new chat builds a new model.
  const chatId = createMemo(() => props.chatId)
  const placement = createDerivedModel(() => new ThreadPlacement(props.session, chatId()))
  const deletable = () => canDeleteChat(placement().chat.get(), props.session.userId, placement().role.get())
  // View-local: Delete Chat's alert, a fresh one each time it is asked for.
  const [deleting, setDeleting] = createSignal<object | undefined>(undefined)
  const titleField = (input: HTMLInputElement) => {
    const { chatId, renaming } = props
    return effect(() => {
      if (renaming.get() !== chatId) return
      untracked(() => {
        renaming.set(undefined)
        input.focus()
        input.select()
      })
    })
  }
  return (
    <>
      <form
        onSubmit={(event: FormSubmitEvent) => {
          event.preventDefault()
          void submitKeepingFocus(event.currentTarget, () => draft().save())
        }}
        {...stylex.attrs(styles.form)}
      >
        <h3 {...stylex.attrs(styles.subtitle)}>Thread</h3>
        <div {...stylex.attrs(styles.actions, styles.start, styles.threadIconRow)}>
          <ThreadIconButton
            emoji={props.emoji}
            icon={draft().emoji.get()}
            reply={placement().chat.get()?.parentMessageId !== undefined}
            busy={busy()}
            onChoose={(value) => draft().setEmoji(value)}
          />
          <Show when={draft().emoji.get()}>
            <Button size="small" busy={busy()} onClick={() => draft().setEmoji("")}>
              Remove Icon
            </Button>
          </Show>
        </div>
        <TextField
          ref={attach(titleField)}
          label="Title"
          name="title"
          // What the text is compared with before Escape may leave the page.
          defaultValue={draft().saved.get().title}
          value={draft().title.get()}
          maxlength={200}
          autocomplete="off"
          busy={busy()}
          onInput={(event) => draft().setTitle(event.currentTarget.value)}
        />
        <ErrorText form={draft().form} />
        <div {...stylex.attrs(styles.actions, styles.start)}>
          <Button type="submit" busy={busy()} disabled={!busy() && !draft().savable.get()}>
            {busy() ? "Saving…" : "Save"}
          </Button>
          <Show when={draft().form.done.get()}>
            <span role="status" {...stylex.attrs(styles.description)}>
              Saved
            </span>
          </Show>
        </div>
      </form>
      <ThreadPlacementForm session={props.session} model={placement()} />
      <Show when={deletable()}>
        <div {...stylex.attrs(styles.form, styles.secondaryForm)}>
          <div {...stylex.attrs(styles.actions, styles.start)}>
            <Button variant="destructive" onClick={() => setDeleting({})}>
              Delete Chat…
            </Button>
          </div>
        </div>
      </Show>
      <Show when={deleting()} keyed>
        {(_asked) => (
          <ChatExitLauncher
            session={props.session}
            chatId={props.chatId}
            exit="delete"
            chatTitle={draft().saved.get().title.trim() || "New thread"}
            onDone={(text) => props.onDeleted(text)}
          />
        )}
      </Show>
    </>
  )
}

/** Public or private, and which space (or Home): the Mac's thread visibility and Move Thread. */
/** The thread's icon, which opens the emoji picker (Mac `EmojiTextFieldPicker`). */
function ThreadIconButton(props: {
  emoji: EmojiServices
  icon: string
  reply: boolean
  busy: boolean
  onChoose: (emoji: string) => void
}) {
  // The session's emoji is fixed for the signed-in shell's life.
  const picker = createModel(() => new ComposerEmojiPicker({ services: props.emoji, onInsert: (value) => props.onChoose(value), placement: "bottom-start" }))
  return (
    <>
      <button
        type="button"
        // Held first: the picker's own click comes after.
        ref={[attach(holdWhileBusy), attach(picker.trigger)]}
        aria-label="Thread icon"
        title="Choose an emoji for this thread"
        aria-disabled={props.busy ? "true" : undefined}
        {...stylex.attrs(styles.threadIcon, props.busy && styles.busy)}
      >
        <ThreadAvatar size={56} emoji={props.icon} reply={props.reply} />
      </button>
      <ComposerEmojiPopover controller={picker} />
    </>
  )
}

function ThreadPlacementForm(props: Common & { model: ThreadPlacement }) {
  const model = () => props.model
  const chat = () => model().chat.get()
  const spaces = () => model().spaces.spaces.get()
  const busy = () => model().form.busy.get()
  // Choosing who keeps a thread made private.
  const forms = createDerivedModel(() => new InlineForms(props.model.form))
  const publishing = createModel(() => new Confirmation(props.session))
  // The server lets the thread's creator or the space's admins change these; DMs have none.
  const editable = () => {
    const row = chat()
    if (!row || row.peerUserId !== undefined) return undefined
    const role = model().role.get()
    if (row.createdBy !== props.session.userId && role !== "owner" && role !== "admin") return undefined
    return row
  }
  const current = () => chat()?.spaceId
  const space = () => spaces().find((row) => row.id === current())
  // Moves go between Home and a space, not from one space to another (the server's rule).
  const targets = () => (current() !== undefined ? spaces().filter((row) => row.id === current()) : spaces())
  return (
    <Show when={editable()}>
      {(chat) => (
        <>
          <Switch>
            <Match when={forms().current.get() ? current() : undefined}>
              {(spaceId) => (
                <PrivateMembersForm model={model()} spaceId={spaceId()} me={props.session.userId} forms={forms()} />
              )}
            </Match>
            {/* A move or a new list of spaces makes a new form, so the select shows where the thread is. */}
            <Match when={`${current() ?? "home"}:${spaces().length}`} keyed>
              <form
                onSubmit={(event: FormSubmitEvent) => {
                  event.preventDefault()
                  const target = value(event.currentTarget, "space")
                  void model().move(target === "home" ? undefined : (target as SpaceID))
                }}
                {...stylex.attrs(styles.form, styles.secondaryForm)}
              >
                <h3 {...stylex.attrs(styles.subtitle)}>Visibility and Place</h3>
                <Show when={current() !== undefined} fallback={<p {...stylex.attrs(styles.description)}>In Home: only the people in it can see it.</p>}>
                  <div {...stylex.attrs(styles.actions, styles.start)}>
                    <p {...stylex.attrs(styles.description)}>
                      {chat().isPublic ? `Public: everyone in ${space()?.name ?? "the space"} can see it.` : "Private: only the people in it can see it."}
                    </p>
                    <Show
                      when={chat().isPublic}
                      fallback={
                        <Button busy={busy()} onClick={() => publishing.ask()}>
                          Make Public…
                        </Button>
                      }
                    >
                      <Button busy={busy()} ref={attach(forms().opener("private"))} onClick={() => forms().open("private")}>
                        Make Private…
                      </Button>
                    </Show>
                  </div>
                </Show>
                <Show
                  when={!chat().isPublic}
                  // The server moves private threads only.
                  fallback={<p {...stylex.attrs(styles.description)}>Make it private to move it to Home.</p>}
                >
                  <label {...stylex.attrs(styles.field)}>
                    <span {...stylex.attrs(styles.label)}>Move to</span>
                    <SelectFrame>
                      <select
                        ref={attach(holdWhileBusy)}
                        name="space"
                        aria-disabled={busy() ? "true" : undefined}
                        {...sx(styles.select, busy() && styles.busy)}
                      >
                        <option value="home" defaultSelected={current() === undefined}>
                          Home
                        </option>
                        <For each={targets()}>
                          {(row) => (
                            <option value={row.id} defaultSelected={row.id === current()}>
                              {row.name}
                            </option>
                          )}
                        </For>
                      </select>
                    </SelectFrame>
                  </label>
                  <div {...stylex.attrs(styles.actions, styles.start)}>
                    <Button type="submit" busy={busy()}>
                      {busy() ? "Saving…" : "Move"}
                    </Button>
                  </div>
                </Show>
                <ErrorText form={model().form} />
              </form>
            </Match>
          </Switch>
          <ConfirmDialog
            confirmation={publishing}
            title="Make this thread public?"
            description="Everyone in this space will be able to read and join it."
            action="Make Public"
            busyAction="Saving…"
            destructive={false}
            onConfirm={() => void publishing.confirm((form) => model().makePublic(form))}
          />
        </>
      )}
    </Show>
  )
}

/** The space's user groups: everyone sees them; admins and the owner create, edit and delete them. */
function GroupsSection(props: Common & { spaceId: SpaceID; members: readonly SpaceMemberEntry[]; canManage: boolean }) {
  // Made inside its space's pane, so the space is fixed.
  const model = createModel(() => new SpaceGroups(props.session, props.spaceId))
  const groups = () => model.groups.get()
  const busy = () => model.form.busy.get()
  // The group being edited, or "new".
  const forms = createModel(() => new InlineForms(model.form))
  const deletion = createModel(() => new Confirmation(props.session))
  const remove = async () => {
    const groupId = forms.current.peek()
    if (!groupId || groupId === "new") return
    if (await deletion.confirm((form) => form.run({ kind: "deleteUserGroup", groupId }, "delete the group"))) forms.close()
  }
  return (
    <>
      <Switch>
        <Match when={groups().length === 0 && !props.canManage && model.missing.get() !== "failed"}>{null}</Match>
        {/* A new group to edit is a new form. */}
        <Match when={props.canManage ? forms.current.get() : undefined} keyed>
          {(editingId) => {
            // Known to be new by what was pressed: a group that is gone meanwhile must not be saved as a new one.
            const isNew = editingId === "new"
            const group = () => (!isNew ? groups().find((row) => row.id === editingId) : undefined)
            return (
              <InlineForm
                forms={forms}
                onSubmit={(form) => {
                  const data = new FormData(form)
                  const name = String(data.get("name") ?? "")
                  const editingGroup = group()
                  // People in the group the list does not show (not loaded) stay in it.
                  const shown = new Set(props.members.map(({ member }) => member.userId))
                  const hidden = (editingGroup?.userIds ?? []).filter((userId) => !shown.has(userId))
                  return model.save(isNew ? undefined : editingId, name, [...hidden, ...(data.getAll("member").map(String) as UserID[])])
                }}
                separated
              >
                <h2 {...stylex.attrs(styles.subtitle)}>{isNew ? "New Group" : "Edit Group"}</h2>
                <TextField label="Name" name="name" defaultValue={group()?.name ?? ""} maxlength={80} autocomplete="off" busy={busy()} />
                <ul {...stylex.attrs(styles.memberList)}>
                  <For each={props.members} keyed={memberKey}>
                    {(entry) => {
                      const name = () => {
                        const user = entry().user
                        return user ? userDisplayName(user) : "Member"
                      }
                      return (
                        <li>
                          <label {...stylex.attrs(styles.memberRow)}>
                            <input
                              type="checkbox"
                              name="member"
                              value={entry().member.userId}
                              defaultChecked={group()?.userIds.includes(entry().member.userId) ?? false}
                            />
                            <span aria-hidden="true" {...stylex.attrs(styles.memberAvatar)}>
                              <Avatar
                                name={name()}
                                seed={entry().user ? userAvatarSeed(entry().user!) : entry().member.userId}
                                src={entry().user?.photoUrl}
                                transparent={entry().user?.photoTransparent}
                                size="small"
                              />
                            </span>
                            <span dir="auto" {...stylex.attrs(styles.memberName)}>
                              {name()}
                            </span>
                          </label>
                        </li>
                      )
                    }}
                  </For>
                </ul>
                <ErrorText form={model.form} />
                <div {...stylex.attrs(styles.actions, styles.start)}>
                  <Button type="submit" variant="primary" busy={busy()}>
                    {busy() ? "Saving…" : isNew ? "Create Group" : "Save"}
                  </Button>
                  <Button onClick={() => forms.close()} busy={busy()}>
                    Cancel
                  </Button>
                  <Show when={group()}>
                    <Button variant="destructive" busy={busy()} onClick={() => deletion.ask()}>
                      Delete Group…
                    </Button>
                  </Show>
                </div>
              </InlineForm>
            )
          }}
        </Match>
        <Match when={true}>
          <section {...stylex.attrs(styles.form)}>
            <div {...stylex.attrs(styles.field)}>
              <h2 {...stylex.attrs(styles.subtitle)}>Groups{model.missing.get() ? "" : ` (${groups().length})`}</h2>
              <p {...stylex.attrs(styles.description)}>Mention a group to reach everyone in it, or add it to a thread.</p>
            </div>
            <div {...stylex.attrs(rows.card)}>
              <Show when={props.canManage}>
                <button type="button" ref={attach(forms.opener("new"))} onClick={() => forms.open("new")} {...stylex.attrs(rows.row, rows.wide, rows.action)}>
                  <span aria-hidden="true" {...stylex.attrs(rows.rowAvatar, rows.actionIcon)}>
                    <PlusIcon />
                  </span>
                  New Group…
                </button>
              </Show>
              <Show when={groups().length > 0}>
                <ul {...sx(styles.memberList, rows.cardList, props.canManage && styles.afterRow)}>
                  <For each={groups()} keyed={(row) => row.id}>
                    {(row) => (
                      <li {...stylex.attrs(rows.row, rows.wide, rows.line)}>
                        <span {...stylex.attrs(rows.rowText)}>
                          <span dir="auto" {...stylex.attrs(rows.rowTitle)}>
                            @{row().name}
                          </span>
                          <span {...stylex.attrs(rows.rowSubtitle)}>{row().memberCount === 1 ? "1 person" : `${row().memberCount} people`}</span>
                        </span>
                        <Show when={props.canManage}>
                          <Button size="small" ref={attach(forms.opener(row().id))} onClick={() => forms.open(row().id)}>
                            Edit
                          </Button>
                        </Show>
                      </li>
                    )}
                  </For>
                </ul>
              </Show>
              <Show when={groups().length === 0 || model.missing.get() === "failed" ? model.missing.get() : undefined}>
                {(why) => (
                  <p role="status" {...stylex.attrs(styles.waiting)}>
                    <span {...stylex.attrs(styles.late)}>{why() === "failed" ? "Couldn't load the groups." : "Loading groups…"}</span>
                  </p>
                )}
              </Show>
            </div>
          </section>
        </Match>
      </Switch>
      <ConfirmDialog
        confirmation={deletion}
        title="Delete User Group?"
        description="Deletion is only allowed when no private thread grants access through this group. If a thread uses it, nothing changes and Inline will show an error."
        action="Delete"
        busyAction="Deleting…"
        onConfirm={() => void remove()}
      />
    </>
  )
}

/** Who keeps a thread made private (Mac `ChatVisibilityParticipantsSheet`): the space's members, the viewer always in. */
function PrivateMembersForm(props: { model: ThreadPlacement; spaceId: SpaceID; me: UserID; forms: InlineForms }) {
  const busy = () => props.model.form.busy.get()
  return (
    <InlineForm
      forms={props.forms}
      onSubmit={async (form) => {
        const picked = new FormData(form).getAll("member").map(String) as UserID[]
        return (await props.model.makePrivate([...new Set([props.me, ...picked])])) !== undefined
      }}
      separated
    >
      <h3 {...stylex.attrs(styles.subtitle)}>Who keeps this thread?</h3>
      <p {...stylex.attrs(styles.description)}>Only the people you choose see a private thread.</p>
      <ul {...stylex.attrs(styles.memberList)}>
        <For each={props.model.spaceMembers(props.spaceId).get()} keyed={memberKey}>
          {(entry) => {
            const name = () => {
              const user = entry().user
              return user ? userDisplayName(user) : "Member"
            }
            const self = () => entry().member.userId === props.me
            return (
              <li>
                <label {...stylex.attrs(styles.memberRow)}>
                  <input
                    type="checkbox"
                    name="member"
                    value={entry().member.userId}
                    // Everyone who sees it now is kept unless unchecked.
                    defaultChecked={self() || props.model.participants.length === 0 || props.model.participants.includes(entry().member.userId)}
                    disabled={self()}
                  />
                  <span aria-hidden="true" {...stylex.attrs(styles.memberAvatar)}>
                    <Avatar
                      name={name()}
                      seed={entry().user ? userAvatarSeed(entry().user!) : entry().member.userId}
                      src={entry().user?.photoUrl}
                      transparent={entry().user?.photoTransparent}
                      size="small"
                    />
                  </span>
                  <span dir="auto" {...stylex.attrs(styles.memberName)}>
                    {self() ? `${name()} (you)` : name()}
                  </span>
                </label>
              </li>
            )
          }}
        </For>
      </ul>
      <ErrorText form={props.model.form} />
      <div {...stylex.attrs(styles.actions, styles.start)}>
        <Button type="submit" variant="primary" busy={busy()}>
          {busy() ? "Saving…" : "Make Private"}
        </Button>
        <Button onClick={() => props.forms.close()} busy={busy()}>
          Cancel
        </Button>
      </div>
    </InlineForm>
  )
}

// ---------------------------------------------------------------------------
// Bots (Settings > Bots)

/** Your bots (Mac Settings > Bots): New Bot, and per bot Show Token, Replace Token and Delete. */
export function BotsSection(props: Common & { list: BotList }) {
  const model = props.list
  createModel(() => opened(model))
  const bots = () => model.bots.get()
  const token = () => model.token.get()
  const busy = () => model.form.busy.get()
  // The bot whose name and username are being edited, or "new".
  const forms = createModel(() => new InlineForms(model.form))
  const editing = () => forms.current.get()
  // View-local: the bot an alert asks about.
  const [asked, setAsked] = createSignal<{ userId: UserID; name: string } | undefined>(undefined)
  const replacement = createModel(() => new Confirmation(props.session))
  const deletion = createModel(() => new Confirmation(props.session))
  return (
    <div {...stylex.attrs(styles.bots)}>
      <Show when={bots() === undefined}>
        <ServerListStatus list={model.list} loading="Loading your bots…" />
      </Show>
      <ul {...stylex.attrs(styles.memberList)}>
        <For each={bots() ?? []} keyed={(bot) => bot.userId}>
          {(bot) => (
            <li {...stylex.attrs(styles.listRow, styles.form)}>
              <div {...stylex.attrs(styles.listItem)}>
                <BotAvatar session={props.session} userId={bot().userId} name={bot().name} />
                <span {...stylex.attrs(styles.listText)}>
                  <span dir="auto">{bot().name}</span>
                  <Show when={bot().username}>
                    <span {...stylex.attrs(styles.description)}>@{bot().username}</span>
                  </Show>
                </span>
                <ActionsMenu
                  name={bot().name}
                  busy={busy()}
                  hidden={editing() === bot().userId}
                  onDrawn={(element) => forms.opener(bot().userId)(element)}
                  items={(button) => {
                    const ask = (confirmation: Confirmation) => {
                      // As for a member: the alert gives the focus back to ⋯.
                      button.focus()
                      setAsked({ userId: bot().userId, name: bot().name })
                      confirmation.ask()
                    }
                    return [
                      { type: "item", id: "edit", label: "Edit…", onSelect: () => forms.open(bot().userId) },
                      { type: "item", id: "token", label: "Show Token", onSelect: () => void model.reveal(bot().userId) },
                      { type: "item", id: "replace", label: "Replace Token…", onSelect: () => ask(replacement) },
                      { type: "separator", id: "danger" },
                      { type: "item", id: "delete", label: "Delete…", destructive: true, onSelect: () => ask(deletion) },
                    ]
                  }}
                />
              </div>
              <Show when={token()?.botUserId === bot().userId ? token() : undefined}>
                {(token) => (
                  <div {...stylex.attrs(styles.actions, styles.start)}>
                    <code {...stylex.attrs(styles.token)}>{token().token}</code>
                    <Button
                      size="small"
                      onClick={() =>
                        void writeClipboardText({ clipboard: navigator.clipboard, document: document as unknown as ClipboardDocument }, token().token)
                      }
                    >
                      Copy
                    </Button>
                    <Button size="small" onClick={() => model.hideToken()}>
                      Hide Token
                    </Button>
                  </div>
                )}
              </Show>
              <Show when={editing() === bot().userId}>
                <InlineForm
                  forms={forms}
                  onSubmit={(form) => model.update(bot().userId, value(form, "name"), value(form, "username"))}
                >
                  <TextField label="Bot Name" name="name" defaultValue={bot().name} maxlength={64} autocomplete="off" busy={busy()} />
                  <TextField label="Username" name="username" defaultValue={bot().username ?? ""} maxlength={64} autocomplete="off" busy={busy()} />
                  <ErrorText form={model.form} />
                  <div {...stylex.attrs(styles.actions, styles.start)}>
                    <Button type="submit" variant="primary" busy={busy()}>
                      {busy() ? "Saving…" : "Save"}
                    </Button>
                    <Button
                      busy={busy()}
                      onClick={() => {
                        const userId = bot().userId
                        void pickFiles(document as unknown as PickFilesDocument, { accept: "image/jpeg,image/png" }).then(([file]) =>
                          file ? model.setPhoto(userId, file) : undefined,
                        )
                      }}
                    >
                      Change Photo…
                    </Button>
                    <Button busy={busy()} onClick={() => forms.close()}>
                      Cancel
                    </Button>
                  </div>
                </InlineForm>
              </Show>
            </li>
          )}
        </For>
      </ul>
      <div {...stylex.attrs(styles.listRow, styles.form)}>
        <Show when={bots()?.length === 0}>
          <p {...stylex.attrs(styles.description)}>You have no bots yet.</p>
        </Show>
        <Show
          when={editing() === "new"}
          fallback={
            <div {...stylex.attrs(styles.actions, styles.start)}>
              <Button ref={attach(forms.opener("new"))} onClick={() => forms.open("new")}>
                New Bot…
              </Button>
            </div>
          }
        >
          <InlineForm forms={forms} onSubmit={(form) => model.create(value(form, "name"), value(form, "username"))}>
            <TextField label="Bot Name" name="name" maxlength={64} autocomplete="off" busy={busy()} />
            <TextField label="Username" name="username" placeholder="username_bot" maxlength={64} autocomplete="off" busy={busy()} />
            <p {...stylex.attrs(styles.description)}>Usernames end with “bot” and are not case-sensitive.</p>
            <ErrorText form={model.form} />
            <div {...stylex.attrs(styles.actions, styles.start)}>
              <Button type="submit" variant="primary" busy={busy()}>
                {busy() ? "Creating…" : "Create Bot"}
              </Button>
              <Button onClick={() => forms.close()} busy={busy()}>
                Cancel
              </Button>
            </div>
          </InlineForm>
        </Show>
        <Show when={editing() === undefined && model.form.error.get()}>
          <ErrorText form={model.form} />
        </Show>
      </div>
      <ConfirmDialog
        confirmation={replacement}
        title="Replace Token?"
        description="This will revoke the existing token. Any integrations using the old token will stop working until updated."
        action="Replace Token"
        busyAction="Replacing…"
        onConfirm={() => {
          const bot = asked()
          if (bot) void replacement.confirm((form) => model.rotate(form, bot.userId))
        }}
      />
      <ConfirmDialog
        confirmation={deletion}
        title="Delete Bot?"
        description={`This will delete ${asked()?.name ?? ""}, revoke its token, and hide it from your bot list. Existing messages stay in history.`}
        action="Delete Bot"
        busyAction="Deleting…"
        onConfirm={() => {
          const bot = asked()
          if (bot) void deletion.confirm((form) => model.remove(form, bot.userId))
        }}
      />
    </div>
  )
}

/** A bot's picture: its user row's photo (asked for while shown), else its letter. */
function BotAvatar(props: { session: AccountSession; userId: UserID; name: string }) {
  // Bot rows are keyed by user ID, so the bot is fixed for this avatar's life.
  const user = createModel(() => new SubscribedUser(props.session, props.userId))
  // The listed name is the row's own, so the colour is the same before the row is here.
  const seed = () => (user.row.get() ? userAvatarSeed(user.row.get()) : props.name)
  return <Avatar name={props.name} seed={seed()} src={user.row.get()?.photoUrl} transparent={user.row.get()?.photoTransparent} size="small" />
}

/** One user's row, kept on the page while a view shows it. */
class SubscribedUser {
  readonly row: ReadSignal<UserRow | undefined>
  readonly #stop: () => void

  constructor(session: AccountSession, userId: UserID) {
    const handle = session.client.subscribe({ kind: "user", userId })
    this.#stop = () => handle.unsubscribe()
    const source = session.client.store.rowByKey(rowKey("user", userId))
    this.row = computed(() => {
      const row = source.get() as UserRow | undefined
      return row?.kind === "user" ? row : undefined
    })
  }

  dispose(): void {
    this.#stop()
  }
}

// ---------------------------------------------------------------------------
// Profile editor (Settings > Account)

/** `draft`: the session's, so it is here again after Settings was left. */
export function ProfileEditor(props: Common & { draft: ProfileDraft }) {
  createModel(() => opened(props.draft))
  const draft = () => props.draft
  const me = () => props.session.me.get()
  const busy = () => draft().form.busy.get()
  const typed = (event: InputEvent & { currentTarget: HTMLInputElement | HTMLTextAreaElement }) =>
    draft().set(event.currentTarget.name as ProfileField, event.currentTarget.value)
  return (
    <form
      {...{ [KEPT_FORM_ATTRIBUTE]: "" }}
      onSubmit={(event: FormSubmitEvent) => {
        event.preventDefault()
        void submitKeepingFocus(event.currentTarget, () => draft().save())
      }}
      {...stylex.attrs(styles.profileForm)}
    >
      <ProfilePhoto me={me()} draft={draft()} />
      <div {...stylex.attrs(styles.profileFields)}>
        <div {...stylex.attrs(styles.names)}>
          <TextField label="First Name" maxlength={64} autocomplete="given-name" name="firstName" value={draft().value("firstName")} busy={busy()} onInput={typed} />
          <TextField label="Last Name" maxlength={64} autocomplete="family-name" name="lastName" value={draft().value("lastName")} busy={busy()} onInput={typed} />
        </div>
        <TextField label="Username" maxlength={64} autocomplete="username" autocapitalize="off" spellcheck="false" name="username" value={draft().value("username")} busy={busy()} onInput={typed} dir="ltr" />
        <TextArea label="Bio" rows={3} name="bio" value={draft().value("bio")} busy={busy()} onInput={typed} />
        <div {...stylex.attrs(styles.saveRow)}>
          <ErrorText form={draft().form} />
          <Show when={draft().form.done.get() && !draft().changed.get()}>
            <span role="status" {...stylex.attrs(styles.description)}>
              Saved
            </span>
          </Show>
          <Button type="submit" variant="primary" busy={busy() || !draft().changed.get()}>
            {busy() ? "Saving…" : "Save"}
          </Button>
        </div>
      </div>
    </form>
  )
}

/** The photo is the button that changes it. */
function ProfilePhoto(props: { me: UserRow | undefined; draft: ProfileDraft }) {
  const busy = () => props.draft.photo.busy.get()
  const name = () => userDisplayName(props.me)
  const pick = async () => {
    const [file] = await pickFiles(document as unknown as PickFilesDocument, { accept: "image/jpeg,image/png" })
    if (file) await props.draft.setPhoto(file)
  }
  const menu = createModel(
    () =>
      new ContextMenuController({
        label: "Photo",
        items: () => [
          { type: "item", id: "change", label: "Change Photo…", onSelect: () => void pick() },
          { type: "item", id: "remove", label: "Remove Photo", destructive: true, onSelect: () => void props.draft.removePhoto() },
        ],
      }),
  )
  return (
    <div {...stylex.attrs(styles.photo)}>
      <button
        type="button"
        aria-label={props.me?.photoUrl ? "Change or Remove Photo" : "Add Photo"}
        aria-haspopup={props.me?.photoUrl ? "menu" : undefined}
        aria-disabled={busy() ? "true" : undefined}
        onClick={(event) => {
          if (busy()) return
          if (props.me?.photoUrl) menu.toggleFrom(event.currentTarget, { keyboard: event.detail === 0 })
          else void pick()
        }}
        {...sx(styles.photoButton, busy() && styles.busy)}
      >
        <Avatar name={name()} seed={props.me && userAvatarSeed(props.me)} src={props.me?.photoUrl} transparent={props.me?.photoTransparent} size="hero" />
        <span aria-hidden="true" {...stylex.attrs(styles.photoCaption)}>
          {busy() ? "Saving…" : props.me?.photoUrl ? "Edit" : "Add Photo"}
        </span>
      </button>
      <MenuContent menu={menu.menu} />
      <Show when={props.draft.photo.error.get()}>
        <ErrorText form={props.draft.photo} />
      </Show>
    </div>
  )
}

const appear = stylex.keyframes({ from: { opacity: 0 }, to: { opacity: 1 } })

const styles = stylex.create({
  page: {
    boxSizing: "border-box",
    blockSize: "100%",
    paddingBlockEnd: covered.bottom,
    overflow: "auto",
    backgroundColor: color.windowBackground,
  },
  missing: {
    display: "grid",
    placeItems: "center",
    boxSizing: "border-box",
    blockSize: "100%",
    margin: 0,
    padding: space.xxl,
    color: color.secondaryLabel,
    fontSize: font.sizeBody,
  },
  column: {
    display: "flex",
    flexDirection: "column",
    gap: space.lg,
    maxInlineSize: 440,
    marginInline: "auto",
    paddingBlock: space.xxl,
    paddingInline: space.xl,
    fontFamily: font.familySystem,
    color: color.label,
  },
  title: { margin: 0, fontSize: font.sizeTitle2, fontWeight: font.weightSemibold },
  subtitle: { margin: 0, fontSize: font.sizeBody, fontWeight: font.weightSemibold },
  description: { margin: 0, fontSize: font.sizeCallout, color: color.secondaryLabel },
  form: { display: "flex", flexDirection: "column", gap: space.md },
  secondaryForm: {
    paddingBlockStart: space.lg,
    borderBlockStartWidth: 1,
    borderBlockStartStyle: "solid",
    borderBlockStartColor: color.separator,
  },
  // Room for the icon's focus ring.
  threadIconRow: { gap: space.lg },
  threadIcon: {
    display: "flex",
    padding: 0,
    borderWidth: 0,
    borderStyle: "none",
    borderRadius: radius.pill,
    backgroundColor: "transparent",
    cursor: "default",
    opacity: { default: 1, ":hover": 0.8 },
    outline: { default: "none", ":focus-visible": `${size.focusRingWidth} solid ${color.focusRing}` },
    outlineOffset: "2px",
  },
  field: { display: "flex", flexDirection: "column", gap: space.xs },
  // As the kit's text field labels itself.
  label: { fontSize: font.sizeCallout, fontWeight: font.weightMedium, color: color.secondaryLabel },
  selectFrame: { position: "relative", display: "flex" },
  select: {
    boxSizing: "border-box",
    appearance: "none",
    flexGrow: 1,
    minInlineSize: 0,
    blockSize: size.control,
    paddingInlineStart: space.md,
    paddingInlineEnd: space.xxxl,
    borderRadius: radius.control,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: color.controlBorder,
    backgroundColor: color.textBackground,
    color: color.label,
    fontFamily: font.familySystem,
    fontSize: font.sizeBody,
    textOverflow: "ellipsis",
    outline: { default: "none", ":focus-visible": `${size.focusRingWidth} solid ${color.focusRing}` },
  },
  busy: { opacity: 0.5 },
  selectArrow: {
    position: "absolute",
    insetBlock: 0,
    insetInlineEnd: space.md,
    display: "inline-flex",
    alignItems: "center",
    color: color.secondaryLabel,
    pointerEvents: "none",
  },
  actions: { display: "flex", alignItems: "center", justifyContent: "flex-end", gap: space.sm },
  start: { justifyContent: "flex-start" },
  error: { margin: 0, minBlockSize: "1.2em", fontSize: font.sizeCallout, color: color.destructive },
  hidden: { visibility: "hidden" },
  linkRow: { display: "flex", alignItems: "center", gap: space.sm },
  link: {
    flexGrow: 1,
    minInlineSize: 0,
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
    paddingBlock: space.xs,
    paddingInline: space.sm,
    borderRadius: radius.control,
    backgroundColor: color.control,
    fontSize: font.sizeCallout,
  },
  // As the rows of the settings pages, which these are among.
  listRow: {
    paddingBlock: space.md,
    paddingInline: space.lg,
    borderBlockStartWidth: 1,
    borderBlockStartStyle: "solid",
    borderBlockStartColor: color.separator,
  },
  // The first row's line lies under the card's edge.
  bots: { marginBlockStart: -1 },
  firstRow: { marginBlockStart: -1 },
  deviceIcon: { display: "inline-flex", flexShrink: 0, color: color.secondaryLabel },
  listItem: { display: "flex", alignItems: "center", gap: space.md },
  listText: { display: "flex", flexDirection: "column", flexGrow: 1, minInlineSize: 0, gap: space.xxs, fontSize: font.sizeBody, overflowWrap: "anywhere" },
  // In a card, where the first row will be, with its height.
  waiting: {
    boxSizing: "border-box",
    display: "flex",
    alignItems: "center",
    minBlockSize: "42px",
    margin: 0,
    paddingInline: space.lg,
    fontSize: font.sizeCallout,
    color: color.secondaryLabel,
  },
  // Its first row's line is the one under the row above.
  afterRow: { marginBlockStart: 0 },
  memberOpen: {
    display: "flex",
    alignItems: "center",
    alignSelf: "stretch",
    gap: space.lg,
    flexGrow: 1,
    minInlineSize: 0,
    margin: 0,
    padding: 0,
    borderWidth: 0,
    borderRadius: radius.small,
    backgroundColor: "transparent",
    color: "inherit",
    fontFamily: "inherit",
    fontSize: "inherit",
    lineHeight: "inherit",
    textAlign: "start",
    cursor: "default",
    outline: { default: "none", ":focus-visible": `${size.focusRingWidth} solid ${color.focusRing}` },
    outlineOffset: "1px",
  },
  invite: { display: "flex", flexDirection: "column", gap: space.lg, paddingInline: space.lg, paddingBlock: `${space.md} ${space.xl}` },
  linkWaiting: { flexGrow: 1 },
  emailRow: { display: "flex", alignItems: "flex-end", gap: space.sm },
  emailField: { flexGrow: 1, minInlineSize: 0 },
  memberList: { listStyle: "none", margin: 0, padding: 0, display: "flex", flexDirection: "column" },
  memberItem: { display: "flex", alignItems: "center", gap: space.xs },
  token: {
    fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
    fontSize: font.sizeCallout,
    wordBreak: "break-all",
    userSelect: "all",
    paddingBlock: space.xs,
    paddingInline: space.sm,
    borderRadius: radius.small,
    backgroundColor: `color-mix(in srgb, ${color.label} 6%, transparent)`,
    maxInlineSize: "100%",
  },
  memberRow: {
    display: "flex",
    alignItems: "center",
    gap: space.sm,
    flexGrow: 1,
    minInlineSize: 0,
    minBlockSize: { default: null, "@media (pointer: coarse)": "42px" },
    paddingBlock: space.xs,
    paddingInline: space.xs,
    borderWidth: 0,
    borderRadius: radius.control,
    backgroundColor: { default: "transparent", ":hover": color.controlHover },
    color: color.label,
    fontSize: font.sizeBody,
    textAlign: "start",
    cursor: "pointer",
  },
  memberAvatar: { display: "inline-flex", flexShrink: 0 },
  /** Not for a list that is here in a moment. */
  late: {
    animationName: appear,
    animationDuration: "1ms",
    animationDelay: "0.6s",
    animationFillMode: "backwards",
  },
  memberName: {
    flexGrow: 1,
    minInlineSize: 0,
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
    // Next to its avatar in either script, as in the sidebar.
    textAlign: stylex.firstThatWorks("match-parent", "-webkit-match-parent"),
  },
  infoTop: { display: "flex", flexDirection: "column", alignItems: "center", textAlign: "center" },
  profileForm: { display: "flex", flexWrap: "wrap", gap: space.xxl, padding: space.xl },
  profileFields: { display: "flex", flexDirection: "column", gap: space.lg, flexGrow: 1, flexBasis: "280px", minInlineSize: 0 },
  names: { display: "flex", flexWrap: "wrap", gap: space.lg },
  saveRow: { display: "flex", alignItems: "center", justifyContent: "flex-end", gap: space.md },
  // Centered on its own line where the fields go under it.
  photo: { display: "flex", flexDirection: "column", alignItems: "center", gap: space.sm, maxInlineSize: "120px", marginInline: "auto", textAlign: "center" },
  photoButton: {
    display: "flex",
    flexDirection: "column",
    alignItems: "center",
    gap: space.sm,
    margin: 0,
    padding: space.xs,
    borderWidth: 0,
    borderStyle: "none",
    borderRadius: radius.content,
    backgroundColor: { default: "transparent", ":hover": color.controlHover },
    color: color.link,
    fontFamily: "inherit",
    cursor: "default",
    outline: { default: "none", ":focus-visible": `${size.focusRingWidth} solid ${color.focusRing}` },
  },
  photoCaption: { fontSize: font.sizeCallout },
})
