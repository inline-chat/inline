/**
 * The account panes: New Thread, Create a Space, an invitation (`/invite/<token>`),
 * a space's members and invitations, and a person's profile. Each pane's
 * logic is in `form-model.ts`; these views read signals and forward input.
 * Form values are read from the form on submit (no controlled inputs), except
 * New Thread's and Create a Space's: those are the session's (`page-forms.ts`).
 *
 * Models: the session is fixed for the signed-in shell's life, and the pane
 * area makes a new pane view per space, user, invite or handle, so those
 * panes build their models once (`createModel`). Thread settings live in
 * chat info, which can move to another chat while it stays, so what they
 * build from the chat follows it (`createDerivedModel`).
 */

import { userAvatarSeed, userDisplayName } from "@inline/chat-ui"
import { rowKey, type ChatRow, type MemberRow, type UserRow } from "@inline/core-protocol"
import type { ChatID, SpaceID, UserID } from "@inline/ids"
import { pickFiles, writeClipboardText, type ClipboardDocument, type PickFilesDocument } from "@inline/platform"
import { computed, effect, untracked, type ReadSignal, type Signal } from "@inline/reactive"
import { attach, attachCurrent, createDerivedModel, createModel } from "@inline/reactive/solid"
import { LazyContextMenu } from "@inline/ui"
import { Avatar, Button, ChevronDownIcon, holdWhileBusy, IconButton, LazyMenuContent, sx, TextField, ThreadAvatar } from "@inline/ui/solid"
import { color } from "@inline/ui/tokens/color.stylex"
import { font } from "@inline/ui/tokens/font.stylex"
import { radius } from "@inline/ui/tokens/radius.stylex"
import { size } from "@inline/ui/tokens/size.stylex"
import { space } from "@inline/ui/tokens/space.stylex"
import { type Destination, isValidInviteToken } from "@inline/view"
import type { AccountSession } from "@inline/view/features"
import type { JSX } from "@solidjs/web"
import * as stylex from "@stylexjs/stylex"
import { children, createMemo, createSignal, For, Match, Show, Switch } from "solid-js"
import { canDeleteChat } from "../chat/chat-exit"
import { type ComposerEmojiSource, ComposerEmojiSlot } from "../chat/composer-emoji"
import { ChatExitLauncher } from "../chat/ChatExitDialog"
import { AddPeopleBody } from "../chat-info"
import { ConfirmDialog } from "./ConfirmDialog"
import { ActionForm, BotList, Confirmation, DeviceList, type ServerList, SpaceGroups, SpaceInvites, type ThreadDraft, ThreadPlacement, UserProfile } from "./form-model"
import { type FormSubmitEvent, InlineForm, InlineForms, submitKeepingFocus } from "./InlineForm"
import type { CreateSpaceForm, NewThreadForm } from "./page-forms"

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
    <>
      <ErrorText form={props.list.load} />
      <Show
        when={failed()}
        fallback={<p {...stylex.attrs(styles.description)}>{props.list.offline.get() ? "You're offline." : props.loading}</p>}
      >
        <div {...stylex.attrs(styles.actions, styles.start)}>
          <Button size="small" onClick={() => void props.list.refresh()}>
            Try Again
          </Button>
        </div>
      </Show>
    </>
  )
}

// ---------------------------------------------------------------------------
// New thread

/** False once the pane is gone: an answer that comes later must not move the user. */
const createPresence = () =>
  createModel(() => {
    const presence = { here: true, dispose: () => void (presence.here = false) }
    return presence
  })

/**
 * `form` is the session's, so it is here again after the pane was left.
 * `onChatOpened`: the page gave way to the chat it made, which takes typing at once.
 */
export function NewThreadPane(props: Common & { form: NewThreadForm; spaceId?: SpaceID | undefined; onChatOpened?: () => void }) {
  const presence = createPresence()
  // The pane area makes a new pane per space, and the form is the same for all of them.
  createModel(() => {
    props.form.opened(props.spaceId)
    return {}
  })
  const form = () => props.form.form
  const busy = () => form().busy.get()
  const submit = async (event: FormSubmitEvent) => {
    event.preventDefault()
    const { workspace } = props.session
    const element = event.currentTarget
    const chatId = await submitKeepingFocus(element, () => props.form.submit())
    if (!presence.here || chatId === undefined) return
    const { onChatOpened } = props
    workspace.replace({ kind: "chat", chatId })
    onChatOpened?.()
  }
  return (
    <Page>
      <form onSubmit={(event) => void submit(event)} {...stylex.attrs(styles.form)}>
        <TextField
          ref={attach(focusOnMount)}
          label="Title"
          name="title"
          maxlength={200}
          autocomplete="off"
          busy={busy()}
          value={props.form.title.get()}
          onInput={(event) => {
            props.form.title.set(event.currentTarget.value)
            form().clearError()
          }}
        />
        <label {...stylex.attrs(styles.field)}>
          <span {...stylex.attrs(styles.label)}>Where</span>
          <SelectFrame>
            <select
              ref={attach(holdWhileBusy)}
              name="space"
              aria-disabled={busy() ? "true" : undefined}
              onChange={(event) => props.form.choose(event.currentTarget.value === "home" ? undefined : (event.currentTarget.value as SpaceID))}
              {...sx(styles.select, busy() && styles.busy)}
            >
              <option value="home" selected={props.form.where.get() === undefined}>
                Home (only people you add)
              </option>
              {/* The form's space is selected once its option arrives with the list. */}
              <For each={props.form.spaces.spaces.get()}>
                {(row) => (
                  <option value={String(row.id)} selected={row.id === props.form.where.get()}>
                    {row.name} (everyone in the space)
                  </option>
                )}
              </For>
            </select>
          </SelectFrame>
        </label>
        <Show when={props.form.where.get() === undefined}>
          <div {...stylex.attrs(styles.field)}>
            <span {...stylex.attrs(styles.label)}>People (optional)</span>
            <AddPeopleBody model={props.form.people} embedded />
          </div>
        </Show>
        <ErrorText form={form()} />
        <div {...stylex.attrs(styles.actions)}>
          <Button type="submit" variant="primary" busy={busy()}>
            {busy() ? "Creating…" : "Create Thread"}
          </Button>
        </div>
      </form>
    </Page>
  )
}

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
  let button: HTMLElement | undefined
  const remove = (block: boolean) => {
    // A mouse press on ⋯ leaves the focus alone, and the closing menu may still have it: the alert gives it back to ⋯.
    button?.focus()
    props.remove(block)
  }
  // Rebuilt when the name (its label) changes, not on every change to the member's row (a memo);
  // the items read the member when the menu opens.
  const name = createMemo(() => props.name)
  const menu = createDerivedModel(() => {
    const label = `${name()} actions`
    return new LazyContextMenu({
      label,
      items: () => {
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
        return [
          role("admin", "Admin"),
          role("member", "Member"),
          role("guest", "Guest"),
          { type: "separator" as const, id: "danger" },
          { type: "item" as const, id: "remove", label: "Remove from Space…", destructive: true, onSelect: () => remove(false) },
          ...(props.publicSpace
            ? []
            : [{ type: "item" as const, id: "block", label: "Block and Remove…", destructive: true, onSelect: () => remove(true) }]),
        ]
      },
    })
  })
  return (
    <>
      <IconButton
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
      <LazyMenuContent menu={menu()} />
    </>
  )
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
  const busy = () => model.form.busy.get()
  const sending = () => model.emailForm.busy.get()
  const leaving = () => model.leaveForm.busy.get()
  const managing = () => model.memberForm.busy.get()
  const members = () => model.members.get()
  // View-local: Leave asks once, and not within a double click.
  const [confirmLeave, setConfirmLeave] = createSignal(false)
  const [armedAt, setArmedAt] = createSignal(0)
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
  const leave = async () => {
    if (!confirmLeave()) {
      setConfirmLeave(true)
      setArmedAt(Date.now())
      return
    }
    // The second click of a double click is not a confirmation.
    if (Date.now() - armedAt() < CONFIRM_DELAY_MS) return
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
    if (await model.leave(isOwner())) for (const pane of affected) workspace.replace({ kind: "empty" }, pane.id)
    setConfirmLeave(false)
  }
  const submit = async (event: FormSubmitEvent) => {
    event.preventDefault()
    const element = event.currentTarget
    if (await submitKeepingFocus(element, () => model.inviteEmail(value(element, "email")))) element.reset()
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
        <Page title={space().name} description={canManage() ? "Invite people with a link or by email." : undefined}>
          {/* The server gives a link and takes invitations from admins only. */}
          <Show when={canManage()}>
            <section {...stylex.attrs(styles.form)}>
              <h2 {...stylex.attrs(styles.subtitle)}>Invite Link</h2>
              <Show
                when={model.link.get()}
                fallback={
                  <div {...stylex.attrs(styles.actions, styles.start)}>
                    <Show
                      when={model.noLink.get()}
                      fallback={
                        <Button onClick={() => void model.loadLink()} busy={busy()}>
                          {busy() ? "Getting Link…" : "Show Invite Link"}
                        </Button>
                      }
                    >
                      <span {...stylex.attrs(styles.description)}>This space has no invite link.</span>
                      <Button onClick={() => void model.loadLink(true)} busy={busy()}>
                        {busy() ? "Creating Link…" : "Create Link"}
                      </Button>
                    </Show>
                  </div>
                }
              >
                {(link) => (
                  <div {...stylex.attrs(styles.linkRow)}>
                    <code dir="ltr" {...stylex.attrs(styles.link)}>
                      {link()}
                    </code>
                    <Show when={props.copyText}>
                      <Button onClick={() => props.copyText?.(link())}>Copy</Button>
                    </Show>
                  </div>
                )}
              </Show>
              <ErrorText form={model.form} />
            </section>
            <form onSubmit={(event) => void submit(event)} {...stylex.attrs(styles.form, styles.secondaryForm)}>
              <h2 {...stylex.attrs(styles.subtitle)}>Invite by Email</h2>
              <TextField label="Email" name="email" type="email" autocomplete="off" readonly={sending()} onInput={() => model.emailForm.clearError()} />
              <ErrorText form={model.emailForm} />
              <Show when={model.invited.get().length > 0}>
                <p {...stylex.attrs(styles.description)}>Invited: {model.invited.get().join(", ")}</p>
              </Show>
              <div {...stylex.attrs(styles.actions)}>
                <Button type="submit" variant="primary" busy={sending()}>
                  {sending() ? "Sending…" : "Send Invitation"}
                </Button>
              </div>
            </form>
          </Show>
          <div {...stylex.attrs(styles.actions, styles.start, styles.secondaryForm)}>
            <Button onClick={() => props.session.workspace.open({ kind: "newThread", spaceId: props.spaceId })}>New Thread in This Space</Button>
          </div>
          <Show when={members().length > 0}>
            <section {...stylex.attrs(styles.form, styles.secondaryForm)}>
              <h2 {...stylex.attrs(styles.subtitle)}>Members ({members().length})</h2>
              <ul {...stylex.attrs(styles.memberList)}>
                <For each={members()} keyed={memberKey}>
                  {(entry) => {
                    const member = () => entry().member
                    const user = () => entry().user
                    const name = () => {
                      const row = user()
                      return row ? userDisplayName(row) : "Member"
                    }
                    return (
                      <li {...stylex.attrs(styles.memberItem)}>
                        <button
                          type="button"
                          onClick={() => props.session.workspace.open({ kind: "user", userId: member().userId })}
                          {...stylex.attrs(styles.memberRow)}
                        >
                          <Avatar name={name()} seed={user() ? userAvatarSeed(user()!) : member().userId} src={user()?.photoUrl} transparent={user()?.photoTransparent} size="small" />
                          <span dir="auto" {...stylex.attrs(styles.memberName)}>
                            {name()}
                          </span>
                          <span {...stylex.attrs(styles.description)}>{roleLabel(member())}</span>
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
            <GroupsSection session={props.session} spaceId={props.spaceId} members={members()} canManage={canManage()} />
            <div {...stylex.attrs(styles.form, styles.secondaryForm)}>
              <ErrorText form={model.leaveForm} />
              <div {...stylex.attrs(styles.actions, styles.start)}>
                <Button variant="destructive" onClick={() => void leave()} busy={leaving()}>
                  {isOwner()
                    ? leaving()
                      ? "Deleting…"
                      : confirmLeave()
                        ? "Delete for Everyone"
                        : "Delete Space…"
                    : leaving()
                      ? "Leaving…"
                      : confirmLeave()
                        ? "Leave for Good"
                        : "Leave Space…"}
                </Button>
                <Show when={confirmLeave() && !leaving()}>
                  <Button onClick={() => setConfirmLeave(false)}>Cancel</Button>
                </Show>
              </div>
              <Show when={confirmLeave()}>
                <p {...stylex.attrs(styles.description)}>
                  {isOwner()
                    ? "The space and all its threads are deleted for everyone in it. This can't be undone."
                    : "You lose its threads until someone invites you again."}
                </p>
              </Show>
            </div>
          </Show>
        </Page>
      )}
    </Show>
  )
}

// ---------------------------------------------------------------------------
// A person's profile

export function UserPane(props: Common & { userId: UserID; onChatOpened?: () => void }) {
  const presence = createPresence()
  // The pane area makes a new pane per user.
  const profile = createModel(() => new UserProfile(props.session, props.userId))
  const form = createModel(() => new ActionForm(props.session))
  const user = () => profile.user.get()
  const busy = () => form.busy.get()
  const name = () => {
    const row = user()
    return row ? userDisplayName(row) : ""
  }
  const message = async () => {
    const outcome = await form.run({ kind: "openDirectChat", userId: props.userId }, "open the chat")
    const chatId = outcome?.created?.chatId
    if (chatId === undefined || !presence.here) return
    const { onChatOpened } = props
    props.session.workspace.replace({ kind: "chat", chatId })
    onChatOpened?.()
  }
  return (
    <Show when={user() || !profile.known.get()} fallback={<Missing>This person isn't available.</Missing>}>
      <Page title="">
        <div {...stylex.attrs(styles.profile)}>
          <Show when={user()}>
            {(user) => <Avatar name={name()} seed={userAvatarSeed(user())} src={user().photoUrl} transparent={user().photoTransparent} size="large" label={`${name()}'s photo`} />}
          </Show>
          <h1 dir="auto" {...stylex.attrs(styles.title)}>
            {name()}
          </h1>
          <Show when={user()?.username}>
            <p dir="auto" {...stylex.attrs(styles.description)}>
              @{user()?.username}
            </p>
          </Show>
          <ErrorText form={form} />
          <Show when={user() && props.userId !== props.session.userId}>
            <Button variant="primary" onClick={() => void message()} busy={busy()}>
              {busy() ? "Opening…" : "Send Message"}
            </Button>
          </Show>
        </div>
      </Page>
    </Show>
  )
}

// ---------------------------------------------------------------------------
// Signed-in devices (Settings > Account)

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

export function DeviceSessions(props: Common) {
  const list = createModel(() => new DeviceList(props.session))
  // View-local: the device the alert asks about.
  const [asked, setAsked] = createSignal<{ id: string; name: string } | undefined>(undefined)
  return (
    <div {...stylex.attrs(styles.form)}>
      <Show
        when={list.sessions.get()}
        fallback={<ServerListStatus list={list.list} loading="Loading devices…" />}
      >
        {(sessions) => (
          <ul {...stylex.attrs(styles.memberList)}>
            <For each={sessions()} keyed={(device) => device.id}>
              {(device) => {
                const name = () => device().deviceName ?? clientLabel(device().clientType)
                const place = () => [device().city, device().country].filter(Boolean).join(", ")
                const when = () =>
                  new Date(device().lastActiveAt * 1000).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })
                return (
                  <li {...stylex.attrs(styles.deviceRow)}>
                    <span {...stylex.attrs(styles.memberName)}>
                      <span dir="auto">{name()}</span>
                      <span {...stylex.attrs(styles.description)}>
                        {" · "}
                        {device().current ? "This device" : `${clientLabel(device().clientType)}${place() ? `, ${place()}` : ""} · ${when()}`}
                      </span>
                    </span>
                    <Show when={!device().current}>
                      <Button
                        size="small"
                        variant="destructive"
                        onClick={() => {
                          setAsked({ id: device().id, name: name() })
                          list.signingOut.ask()
                        }}
                      >
                        Sign Out…
                      </Button>
                    </Show>
                  </li>
                )
              }}
            </For>
          </ul>
        )}
      </Show>
      <ConfirmDialog
        confirmation={list.signingOut}
        title={`Sign Out ${asked()?.name ?? ""}?`}
        description="This signs that device or client out of your account."
        action="Sign Out"
        busyAction="Signing Out…"
        onConfirm={() => {
          const device = asked()
          if (device) void list.signOut(device.id)
        }}
      />
    </div>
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
    emoji?: ComposerEmojiSource | undefined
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
        {...stylex.attrs(styles.form, styles.secondaryForm)}
      >
        <h3 {...stylex.attrs(styles.subtitle)}>Thread</h3>
        <Show when={props.emoji}>
          {(emoji) => (
            <div {...stylex.attrs(styles.actions, styles.start, styles.threadIconRow)}>
              <ThreadIconButton
                emoji={emoji()}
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
          )}
        </Show>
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
/** The thread's icon, which opens the emoji picker (Mac `EmojiTextFieldPicker`). The picker's code loads on the first press. */
function ThreadIconButton(props: {
  emoji: ComposerEmojiSource
  icon: string
  reply: boolean
  busy: boolean
  onChoose: (emoji: string) => void
}) {
  // The session's emoji is fixed for the signed-in shell's life.
  const slot = createModel(() => new ComposerEmojiSlot({ emoji: props.emoji, insert: (value) => props.onChoose(value), placement: "bottom-start" }))
  const chunk = () => (slot.picker.get() ? slot.chunk.get() : undefined)
  return (
    <>
      <button
        type="button"
        // Held first: the picker's own click comes after.
        ref={[attach(holdWhileBusy), attachCurrent(() => slot.picker.get()?.trigger)]}
        aria-label="Thread icon"
        title="Choose an emoji for this thread"
        aria-disabled={props.busy ? "true" : undefined}
        // Once the picker is there the press is its own.
        onClick={() => {
          if (!slot.picker.peek()) slot.request()
        }}
        {...stylex.attrs(styles.threadIcon, props.busy && styles.busy)}
      >
        <ThreadAvatar size={56} emoji={props.icon} reply={props.reply} />
      </button>
      <Show when={chunk()} keyed>
        {(chunk) => <chunk.ComposerEmojiPopover controller={slot.picker.peek()!} />}
      </Show>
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

/** A destructive button's second click counts only after this long (not the same double click). */
const CONFIRM_DELAY_MS = 400

/** The space's user groups: everyone sees them; admins and the owner create, edit and delete them. */
function GroupsSection(props: Common & { spaceId: SpaceID; members: readonly SpaceMemberEntry[]; canManage: boolean }) {
  // Made inside its space's pane, so the space is fixed.
  const model = createModel(() => new SpaceGroups(props.session, props.spaceId))
  const groups = () => model.groups.get()
  const busy = () => model.form.busy.get()
  // The group being edited, or "new".
  const forms = createModel(() => new InlineForms(model.form))
  // View-local: which group's delete waits for its second click (and since when: a double click must not count as both).
  const [armed, setArmed] = createSignal<{ groupId: string; at: number } | undefined>(undefined)
  return (
    <Switch>
      <Match when={groups().length === 0 && !props.canManage}>{null}</Match>
      {/* A new group to edit is a new form. */}
      <Match when={props.canManage ? forms.current.get() : undefined} keyed>
        {(editingId) => {
          const group = () => (editingId !== "new" ? groups().find((row) => row.id === editingId) : undefined)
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
                return model.save(editingGroup?.id, name, [...hidden, ...(data.getAll("member").map(String) as UserID[])])
              }}
              separated
            >
              <h2 {...stylex.attrs(styles.subtitle)}>{group() ? "Edit Group" : "New Group"}</h2>
              <TextField label="Name" name="name" defaultValue={group()?.name ?? ""} maxlength={100} autocomplete="off" busy={busy()} />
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
                          <Avatar
                            name={name()}
                            seed={entry().user ? userAvatarSeed(entry().user!) : entry().member.userId}
                            src={entry().user?.photoUrl}
                            transparent={entry().user?.photoTransparent}
                            size="small"
                          />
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
                  {busy() ? "Saving…" : group() ? "Save" : "Create Group"}
                </Button>
                <Button
                  onClick={() => {
                    setArmed(undefined)
                    forms.close()
                  }}
                  busy={busy()}
                >
                  Cancel
                </Button>
                <Show when={group()}>
                  {(group) => (
                    <Button
                      variant="destructive"
                      busy={busy()}
                      onClick={() => {
                        const id = group().id
                        const pending = armed()
                        if (pending?.groupId !== id) {
                          setArmed({ groupId: id, at: Date.now() })
                          return
                        }
                        if (Date.now() - pending.at < CONFIRM_DELAY_MS) return
                        setArmed(undefined)
                        void model.remove(id).then((removed) => {
                          if (removed) forms.close()
                        })
                      }}
                    >
                      {armed()?.groupId === group().id ? "Delete for Everyone" : "Delete Group…"}
                    </Button>
                  )}
                </Show>
              </div>
            </InlineForm>
          )
        }}
      </Match>
      <Match when={true}>
        <section {...stylex.attrs(styles.form, styles.secondaryForm)}>
          <h2 {...stylex.attrs(styles.subtitle)}>Groups ({groups().length})</h2>
          <p {...stylex.attrs(styles.description)}>Mention a group to reach everyone in it, or add it to a thread.</p>
          <ul {...stylex.attrs(styles.memberList)}>
            <For each={groups()} keyed={(row) => row.id}>
              {(row) => (
                <li {...stylex.attrs(styles.memberItem)}>
                  <span {...stylex.attrs(styles.memberRow)}>
                    <span dir="auto" {...stylex.attrs(styles.memberName)}>
                      @{row().name}
                    </span>
                    <span {...stylex.attrs(styles.description)}>
                      {row().memberCount === 1 ? "1 person" : `${row().memberCount} people`}
                    </span>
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
          <Show when={props.canManage}>
            <div {...stylex.attrs(styles.actions, styles.start)}>
              <Button ref={attach(forms.opener("new"))} onClick={() => forms.open("new")}>
                New Group…
              </Button>
            </div>
          </Show>
        </section>
      </Match>
    </Switch>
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
                  <Avatar
                    name={name()}
                    seed={entry().user ? userAvatarSeed(entry().user!) : entry().member.userId}
                    src={entry().user?.photoUrl}
                    transparent={entry().user?.photoTransparent}
                    size="small"
                  />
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
// Bots (Settings > Account)

/** Your bots (Mac Settings > Bots): New Bot, and per bot Show Token, Replace Token and Delete. */
export function BotsSection(props: Common) {
  const model = createModel(() => new BotList(props.session))
  const bots = () => model.bots.get()
  const token = () => model.token.get()
  const busy = () => model.form.busy.get()
  // The bot whose name and username are being edited, or "new".
  const forms = createModel(() => new InlineForms(model.form))
  const editing = () => forms.current.get()
  // View-local: a destructive action waiting for its second click.
  const [armed, setArmed] = createSignal<{ id: string; at: number } | undefined>(undefined)
  const confirm = (id: string, run: () => void) => {
    const pending = armed()
    if (pending?.id !== id) {
      setArmed({ id, at: Date.now() })
      return
    }
    if (Date.now() - pending.at < CONFIRM_DELAY_MS) return
    setArmed(undefined)
    run()
  }
  return (
    <div {...stylex.attrs(styles.form)}>
      <Show when={bots() === undefined}>
        <ServerListStatus list={model.list} loading="Loading your bots…" />
      </Show>
      <Show when={bots()?.length === 0}>
        <p {...stylex.attrs(styles.description)}>You have no bots yet.</p>
      </Show>
      <ul {...stylex.attrs(styles.memberList)}>
        <For each={bots() ?? []} keyed={(bot) => bot.userId}>
          {(bot) => (
            <li {...stylex.attrs(styles.botItem)}>
              <div {...stylex.attrs(styles.memberItem)}>
                <span {...stylex.attrs(styles.memberRow)}>
                  <BotAvatar session={props.session} userId={bot().userId} name={bot().name} />
                  <span dir="auto" {...stylex.attrs(styles.memberName)}>
                    {bot().name}
                  </span>
                  <Show when={bot().username}>
                    <span {...stylex.attrs(styles.description)}>@{bot().username}</span>
                  </Show>
                </span>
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
                  <TextField label="Username" name="username" defaultValue={bot().username ?? ""} maxlength={40} autocomplete="off" busy={busy()} />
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
              <div {...stylex.attrs(styles.actions, styles.start)}>
                <Show when={editing() !== bot().userId}>
                  <Button size="small" busy={busy()} ref={attach(forms.opener(bot().userId))} onClick={() => forms.open(bot().userId)}>
                    Edit…
                  </Button>
                </Show>
                <Button size="small" busy={busy()} onClick={() => void model.reveal(bot().userId)}>
                  Show Token
                </Button>
                <Button
                  size="small"
                  busy={busy()}
                  onClick={() => {
                    const userId = bot().userId
                    confirm(`rotate:${userId}`, () => void model.reveal(userId, true))
                  }}
                >
                  {armed()?.id === `rotate:${bot().userId}` ? "Replace for Good" : "Replace Token…"}
                </Button>
                <Button
                  size="small"
                  variant="destructive"
                  busy={busy()}
                  onClick={() => {
                    const userId = bot().userId
                    confirm(`delete:${userId}`, () => {
                      // Its form goes with it, or refusals would be said in a form that is not there.
                      if (editing() === userId) forms.close()
                      void model.remove(userId)
                    })
                  }}
                >
                  {armed()?.id === `delete:${bot().userId}` ? "Delete for Good" : "Delete…"}
                </Button>
              </div>
              <Show when={armed()?.id === `rotate:${bot().userId}`}>
                <p {...stylex.attrs(styles.description)}>The old token stops working; anything using it needs the new one.</p>
              </Show>
              <Show when={armed()?.id === `delete:${bot().userId}`}>
                <p {...stylex.attrs(styles.description)}>Its token is revoked; its messages stay in their chats.</p>
              </Show>
            </li>
          )}
        </For>
      </ul>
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
          <TextField label="Username" name="username" placeholder="username_bot" maxlength={40} autocomplete="off" busy={busy()} />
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
      <Show when={editing() === undefined}>
        <ErrorText form={model.form} />
      </Show>
    </div>
  )
}

/** A bot's picture: its user row's photo (asked for while shown), else its letter. */
function BotAvatar(props: { session: AccountSession; userId: UserID; name: string }) {
  // Bot rows are keyed by user ID, so the bot is fixed for this avatar's life.
  const user = createModel(() => new SubscribedUser(props.session, props.userId))
  return <Avatar name={props.name} seed={props.userId} src={user.row.get()?.photoUrl} transparent={user.row.get()?.photoTransparent} size="small" />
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

export function ProfileEditor(props: Common) {
  const form = createModel(() => new ActionForm(props.session))
  const photo = createModel(() => new ActionForm(props.session))
  const me = () => props.session.me.get()
  const busy = () => form.busy.get()
  const uploading = () => photo.busy.get()
  const changePhoto = async () => {
    const [file] = await pickFiles(document as unknown as PickFilesDocument, { accept: "image/jpeg,image/png" })
    if (!file) return
    await photo.run({ kind: "setProfilePhoto", file, fileName: file.name, mimeType: file.type || "image/jpeg" }, "change your photo")
  }
  const save = async (element: HTMLFormElement) => {
    const firstName = value(element, "firstName").trim()
    if (!firstName) return form.fail("Enter a first name.")
    const lastName = value(element, "lastName").trim()
    const username = value(element, "username").trim().replace(/^@/, "")
    const current = props.session.me.peek()
    // A username can be changed, not taken away.
    if (!username && current?.username) return form.fail("Enter a username.")
    return form.run(
      {
        kind: "updateProfile",
        firstName,
        lastName,
        ...(username && username !== (current?.username ?? "") ? { username } : {}),
      },
      "save your profile",
    )
  }
  return (
    // One form per account; an edit saved elsewhere moves fields the user has not touched.
    <Show when={me() ? String(me()!.id) : undefined} keyed>
      <form
        onSubmit={(event: FormSubmitEvent) => {
          event.preventDefault()
          const element = event.currentTarget
          void submitKeepingFocus(element, () => save(element))
        }}
        {...stylex.attrs(styles.form)}
      >
        <div {...stylex.attrs(styles.actions, styles.start)}>
          <Button onClick={() => void changePhoto()} busy={uploading()}>
            {uploading() ? "Uploading Photo…" : "Change Photo…"}
          </Button>
        </div>
        <ErrorText form={photo} />
        <TextField
          label="First Name"
          name="firstName"
          defaultValue={me()?.firstName ?? ""}
          maxlength={64}
          autocomplete="given-name"
          busy={busy()}
          onInput={() => form.clearError()}
        />
        <TextField label="Last Name" name="lastName" defaultValue={me()?.lastName ?? ""} maxlength={64} autocomplete="family-name" busy={busy()} onInput={() => form.clearError()} />
        <TextField
          label="Username"
          name="username"
          defaultValue={me()?.username ?? ""}
          maxlength={64}
          autocomplete="username"
          autocapitalize="off"
          spellcheck="false"
          dir="ltr"
          busy={busy()}
          onInput={() => form.clearError()}
        />
        <ErrorText form={form} />
        <div {...stylex.attrs(styles.actions)}>
          <Show when={form.done.get()}>
            <span role="status" {...stylex.attrs(styles.description)}>
              Saved
            </span>
          </Show>
          <Button type="submit" variant="primary" busy={busy()}>
            {busy() ? "Saving…" : "Save"}
          </Button>
        </div>
      </form>
    </Show>
  )
}

const styles = stylex.create({
  page: {
    blockSize: "100%",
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
  deviceRow: { display: "flex", alignItems: "center", gap: space.sm, paddingBlock: space.xs },
  memberList: { listStyle: "none", margin: 0, padding: 0, display: "flex", flexDirection: "column" },
  memberItem: { display: "flex", alignItems: "center", gap: space.xs },
  botItem: { display: "flex", flexDirection: "column", gap: space.xs, paddingBlock: space.xs },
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
  memberName: {
    flexGrow: 1,
    minInlineSize: 0,
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
    // Next to its avatar in either script, as in the sidebar.
    textAlign: stylex.firstThatWorks("match-parent", "-webkit-match-parent"),
  },
  profile: { display: "flex", flexDirection: "column", alignItems: "center", gap: space.md, textAlign: "center" },
})
