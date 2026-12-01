/**
 * The account panes: New Thread, Create a Space, an invitation (`/invite/<token>`),
 * a space's members and invitations, and a person's profile. Each pane's
 * logic is in `form-model.ts`; these views read signals and forward input.
 * Form values are read from the form on submit (no controlled inputs).
 */

import { userAvatarSeed, userDisplayName } from "@inline/chat-ui"
import { rowKey, type ChatRow, type MemberRow, type UserRow } from "@inline/core-protocol"
import type { ChatID, SpaceID, UserID } from "@inline/ids"
import { useModel, useSignal } from "@inline/reactive/react"
import { pickFiles, writeClipboardText, type ClipboardDocument, type PickFilesDocument } from "@inline/platform"
import { LazyContextMenu } from "@inline/ui"
import { Avatar, Button, IconButton, LazyMenuContent, TextField } from "@inline/ui/react"
import { color } from "@inline/ui/tokens/color.stylex"
import { font } from "@inline/ui/tokens/font.stylex"
import { radius } from "@inline/ui/tokens/radius.stylex"
import { space } from "@inline/ui/tokens/space.stylex"
import type { AccountSession } from "@inline/view/features"
import * as stylex from "@stylexjs/stylex"
import { useState, type FormEvent, type ReactNode } from "react"
import { AddPeopleBody, createAddPeople } from "../chat-info"
import { computed, signal, type ReadSignal } from "@inline/reactive"
import { ActionForm, BotList, DeviceList, inviteTokenFrom, SpaceGroups, SpaceInvites, SpacesList, ThreadPlacement, UserProfile } from "./form-model"

type Common = {
  readonly session: AccountSession
  /** Write text to the clipboard. */
  readonly copyText?: (text: string) => void
}

const value = (form: HTMLFormElement, name: string): string => {
  const element = form.elements.namedItem(name)
  return element instanceof HTMLInputElement || element instanceof HTMLSelectElement ? element.value : ""
}

const focusOnMount = (element: HTMLInputElement | null) => {
  if (element) queueMicrotask(() => element.focus({ preventScroll: true }))
}

function Page(props: { title: string; description?: ReactNode; children: ReactNode }) {
  return (
    <div {...stylex.props(styles.page)}>
      <div {...stylex.props(styles.column)}>
        <h1 {...stylex.props(styles.title)}>{props.title}</h1>
        {props.description ? <p {...stylex.props(styles.description)}>{props.description}</p> : null}
        {props.children}
      </div>
    </div>
  )
}

function ErrorText(props: { form: ActionForm }) {
  const error = useSignal(props.form.error)
  return (
    <p role="alert" aria-live="polite" {...stylex.props(styles.error, !error && styles.hidden)}>
      {error ?? ""}
    </p>
  )
}

// ---------------------------------------------------------------------------
// New thread

export function NewThreadPane(props: Common & { spaceId?: SpaceID }) {
  const form = useModel(() => new ActionForm(props.session), [props.session])
  const list = useModel(() => new SpacesList(props.session), [props.session])
  // Where the thread goes: Home (private, with the people picked) or a space (every member sees it).
  const where = useModel(() => signal<SpaceID | undefined>(props.spaceId), [props.spaceId])
  const people = useModel(() => {
    const excludeMe: ReadonlySet<UserID> = new Set([props.session.userId])
    const picker = createAddPeople({
      client: props.session.client,
      spaceId: { get: () => undefined, peek: () => undefined },
      excluded: { get: () => excludeMe, peek: () => excludeMe },
      onAdd: () => {},
      embedded: true,
    })
    picker.open()
    return picker
  }, [props.session])
  const spaces = useSignal(list.spaces)
  const busy = useSignal(form.busy)
  const spaceId = useSignal(where)
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const element = event.currentTarget
    const title = value(element, "title").trim()
    if (!title) return form.fail("Give the thread a title.")
    const emoji = value(element, "emoji").trim()
    const participantIds = spaceId === undefined ? [...people.pickedIds.peek()] : []
    const outcome = await form.run(
      {
        kind: "createThread",
        title,
        ...(emoji ? { emoji } : {}),
        ...(spaceId !== undefined ? { spaceId } : {}),
        ...(participantIds.length > 0 ? { participantIds } : {}),
      },
      "create the thread",
    )
    const chatId = outcome?.created?.chatId
    if (chatId !== undefined) props.session.workspace.replace({ kind: "chat", chatId })
  }
  return (
    <Page title="New Thread" description="Start a conversation about one topic.">
      <form onSubmit={(event) => void submit(event)} {...stylex.props(styles.form)}>
        <TextField ref={focusOnMount} label="Title" name="title" maxLength={200} autoComplete="off" disabled={busy} onInput={() => form.clearError()} />
        <TextField label="Emoji (optional)" name="emoji" maxLength={8} autoComplete="off" disabled={busy} style={styles.short} />
        <label {...stylex.props(styles.field)}>
          <span {...stylex.props(styles.label)}>Where</span>
          <select
            key={spaces.length}
            name="space"
            defaultValue={props.spaceId !== undefined ? String(props.spaceId) : "home"}
            disabled={busy}
            onChange={(event) => where.set(event.currentTarget.value === "home" ? undefined : (event.currentTarget.value as SpaceID))}
            {...stylex.props(styles.select)}
          >
            <option value="home">Home (only people you add)</option>
            {spaces.map((row) => (
              <option key={row.id} value={String(row.id)}>
                {row.name} (everyone in the space)
              </option>
            ))}
          </select>
        </label>
        {spaceId === undefined ? (
          <div {...stylex.props(styles.field)}>
            <span {...stylex.props(styles.label)}>People (optional)</span>
            <AddPeopleBody model={people} embedded />
          </div>
        ) : null}
        <ErrorText form={form} />
        <div {...stylex.props(styles.actions)}>
          <Button type="submit" variant="primary" disabled={busy}>
            {busy ? "Creating…" : "Create Thread"}
          </Button>
        </div>
      </form>
    </Page>
  )
}

// ---------------------------------------------------------------------------
// Create a space

export function CreateSpacePane(props: Common) {
  const form = useModel(() => new ActionForm(props.session), [props.session])
  const busy = useSignal(form.busy)
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const name = value(event.currentTarget, "name").trim()
    if (!name) return form.fail("Give the space a name.")
    const outcome = await form.run({ kind: "createSpace", name }, "create the space")
    const spaceId = outcome?.created?.spaceId
    if (spaceId !== undefined) props.session.workspace.replace({ kind: "space", spaceId, page: "members" })
  }
  return (
    <Page title="Create a Space" description="A space is where your team's threads live. Invite people once it's made.">
      <form onSubmit={(event) => void submit(event)} {...stylex.props(styles.form)}>
        <TextField ref={focusOnMount} label="Space name" name="name" maxLength={100} autoComplete="organization" disabled={busy} onInput={() => form.clearError()} />
        <ErrorText form={form} />
        <div {...stylex.props(styles.actions)}>
          <Button type="submit" variant="primary" disabled={busy}>
            {busy ? "Creating…" : "Create Space"}
          </Button>
        </div>
      </form>
      <JoinSpaceForm session={props.session} />
    </Page>
  )
}

/** Join with an invite link someone shared. */
function JoinSpaceForm(props: Common & { token?: string }) {
  const form = useModel(() => new ActionForm(props.session), [props.session])
  const busy = useSignal(form.busy)
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const token = props.token ?? inviteTokenFrom(value(event.currentTarget, "link"))
    if (!token) return form.fail("Paste the invite link you were sent.")
    const outcome = await form.run({ kind: "joinSpaceByInvite", token }, "join the space")
    if (!outcome) return
    const spaceId = outcome.created?.spaceId
    if (spaceId !== undefined) props.session.workspace.replace({ kind: "space", spaceId, page: "members" })
    else props.session.workspace.replace({ kind: "allChats" })
  }
  return (
    <form onSubmit={(event) => void submit(event)} {...stylex.props(styles.form, !props.token && styles.secondaryForm)}>
      {props.token ? null : (
        <>
          <h2 {...stylex.props(styles.subtitle)}>Have an invite link?</h2>
          <TextField label="Invite link" name="link" placeholder="https://inline.chat/invite/…" autoComplete="off" disabled={busy} onInput={() => form.clearError()} />
        </>
      )}
      <ErrorText form={form} />
      <div {...stylex.props(styles.actions)}>
        <Button type="submit" variant={props.token ? "primary" : "secondary"} disabled={busy}>
          {busy ? "Joining…" : "Join Space"}
        </Button>
      </div>
    </form>
  )
}

// ---------------------------------------------------------------------------
// Invitation (`/invite/<token>`)

export function InvitePane(props: Common & { token: string }) {
  return (
    <Page title="You're invited" description="Join the space to see its threads and chat with its members.">
      <JoinSpaceForm session={props.session} token={props.token} />
    </Page>
  )
}

// ---------------------------------------------------------------------------
// A public space (`/s/<handle>`)

export function JoinPublicSpacePane(props: Common & { handle: string }) {
  const form = useModel(() => new ActionForm(props.session), [props.session])
  const busy = useSignal(form.busy)
  const join = async () => {
    const outcome = await form.run({ kind: "joinPublicSpace", handle: props.handle }, "join the space")
    if (!outcome) return
    const spaceId = outcome.created?.spaceId
    if (spaceId !== undefined) props.session.workspace.replace({ kind: "space", spaceId, page: "members" })
  }
  return (
    <Page title={`Join @${props.handle}`} description="This space is public: join to see its threads and chat with its members.">
      <ErrorText form={form} />
      <div {...stylex.props(styles.actions, styles.start)}>
        <Button variant="primary" onClick={() => void join()} disabled={busy}>
          {busy ? "Joining…" : "Join Space"}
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
  disabled: boolean
  setRole: (role: "admin" | "member" | "guest") => void
  remove: (block: boolean) => void
}) {
  const menu = useModel(
    () =>
      new LazyContextMenu({
        label: `${props.name} actions`,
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
            { type: "item" as const, id: "remove", label: "Remove from Space…", destructive: true, onSelect: () => props.remove(false) },
            { type: "item" as const, id: "block", label: "Block and Remove…", destructive: true, onSelect: () => props.remove(true) },
          ]
        },
      }),
    [props.member, props.name],
  )
  return (
    <>
      <IconButton
        label={`Actions for ${props.name}`}
        icon={<MoreIcon />}
        size="small"
        disabled={props.disabled}
        aria-haspopup="menu"
        onClick={(event) => {
          const rect = event.currentTarget.getBoundingClientRect()
          menu.openAt({ x: rect.left, y: rect.bottom, width: rect.width, height: 0 }, { keyboard: event.detail === 0, returnFocus: event.currentTarget })
        }}
      />
      <LazyMenuContent menu={menu} />
    </>
  )
}

function MoreIcon() {
  return (
    <svg width={14} height={14} viewBox="0 0 16 16" fill="currentColor" aria-hidden="true" focusable="false">
      <circle cx="3.5" cy="8" r="1.4" />
      <circle cx="8" cy="8" r="1.4" />
      <circle cx="12.5" cy="8" r="1.4" />
    </svg>
  )
}

export function SpacePane(props: Common & { spaceId: SpaceID }) {
  const model = useModel(() => new SpaceInvites(props.session, props.spaceId), [props.session, props.spaceId])
  const row = useSignal(model.space)
  const link = useSignal(model.link)
  const noLink = useSignal(model.noLink)
  const busy = useSignal(model.form.busy)
  const sending = useSignal(model.emailForm.busy)
  const invited = useSignal(model.invited)
  const members = useSignal(model.members)
  const leaving = useSignal(model.leaveForm.busy)
  // View-local: Leave asks once, and not within a double click.
  const [confirmLeave, setConfirmLeave] = useState(false)
  const [armedAt, setArmedAt] = useState(0)
  const isOwner = members.some(({ member }) => member.userId === props.session.userId && member.role === "owner")
  const canManage = members.some(
    ({ member }) => member.userId === props.session.userId && (member.role === "owner" || member.role === "admin"),
  )
  const managing = useSignal(model.memberForm.busy)
  // View-local: a removal waiting for its confirmation.
  const [removing, setRemoving] = useState<{ userId: UserID; name: string; block: boolean } | undefined>(undefined)
  const leave = async () => {
    if (!confirmLeave) {
      setConfirmLeave(true)
      setArmedAt(Date.now())
      return
    }
    // The second click of a double click is not a confirmation.
    if (Date.now() - armedAt < CONFIRM_DELAY_MS) return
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
    if (await model.leave(isOwner)) for (const pane of affected) workspace.replace({ kind: "empty" }, pane.id)
    setConfirmLeave(false)
  }
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const element = event.currentTarget
    if (await model.inviteEmail(value(element, "email"))) element.reset()
  }
  return (
    <Page title={row?.name ?? "Space"} description="Invite people with a link or by email.">
      <section {...stylex.props(styles.form)}>
        <h2 {...stylex.props(styles.subtitle)}>Invite link</h2>
        {link ? (
          <div {...stylex.props(styles.linkRow)}>
            <code dir="ltr" {...stylex.props(styles.link)}>
              {link}
            </code>
            {props.copyText ? (
              <Button onClick={() => props.copyText?.(link)}>Copy</Button>
            ) : null}
          </div>
        ) : (
          <div {...stylex.props(styles.actions, styles.start)}>
            {noLink ? (
              <>
                <span {...stylex.props(styles.description)}>This space has no invite link.</span>
                <Button onClick={() => void model.loadLink(true)} disabled={busy}>
                  {busy ? "Creating Link…" : "Create Link"}
                </Button>
              </>
            ) : (
              <Button onClick={() => void model.loadLink()} disabled={busy}>
                {busy ? "Getting Link…" : "Show Invite Link"}
              </Button>
            )}
          </div>
        )}
        <ErrorText form={model.form} />
      </section>
      <form onSubmit={(event) => void submit(event)} {...stylex.props(styles.form, styles.secondaryForm)}>
        <h2 {...stylex.props(styles.subtitle)}>Invite by email</h2>
        <TextField label="Email" name="email" type="email" autoComplete="off" readOnly={sending} onInput={() => model.emailForm.clearError()} />
        <ErrorText form={model.emailForm} />
        {invited.length > 0 ? (
          <p {...stylex.props(styles.description)}>Invited: {invited.join(", ")}</p>
        ) : null}
        <div {...stylex.props(styles.actions)}>
          <Button type="submit" variant="primary" disabled={sending}>
            {sending ? "Sending…" : "Send Invitation"}
          </Button>
        </div>
      </form>
      <div {...stylex.props(styles.actions, styles.start, styles.secondaryForm)}>
        <Button onClick={() => props.session.workspace.open({ kind: "newThread", spaceId: props.spaceId })}>New Thread in This Space</Button>
      </div>
      {members.length > 0 ? (
        <section {...stylex.props(styles.form, styles.secondaryForm)}>
          <h2 {...stylex.props(styles.subtitle)}>Members ({members.length})</h2>
          <ul {...stylex.props(styles.memberList)}>
            {members.map(({ member, user }) => {
              const name = user ? userDisplayName(user) : "Member"
              return (
                <li key={member.id} {...stylex.props(styles.memberItem)}>
                  <button
                    type="button"
                    onClick={() => props.session.workspace.open({ kind: "user", userId: member.userId })}
                    {...stylex.props(styles.memberRow)}
                  >
                    <Avatar name={name} seed={user ? userAvatarSeed(user) : member.userId} src={user?.photoUrl} size="small" />
                    <span dir="auto" {...stylex.props(styles.memberName)}>
                      {name}
                    </span>
                    <span {...stylex.props(styles.description)}>{roleLabel(member)}</span>
                  </button>
                  {canManage && member.userId !== props.session.userId && member.role !== "owner" ? (
                    <MemberMenu
                      member={member}
                      name={name}
                      disabled={managing}
                      setRole={(role) =>
                        void model.memberForm.run({ kind: "setMemberRole", spaceId: props.spaceId, userId: member.userId, role }, "change their role")
                      }
                      remove={(block) => setRemoving({ userId: member.userId, name, block })}
                    />
                  ) : null}
                </li>
              )
            })}
          </ul>
          <ErrorText form={model.memberForm} />
          {removing ? (
            <div role="alertdialog" aria-label="Remove member" {...stylex.props(styles.actions, styles.start)}>
              <p dir="auto" {...stylex.props(styles.description)}>
                {removing.block
                  ? `Remove ${removing.name} and keep them from joining again through a link?`
                  : `Remove ${removing.name} from this space? They lose its threads.`}
              </p>
              <Button
                variant="destructive"
                disabled={managing}
                onClick={() => {
                  const target = removing
                  setRemoving(undefined)
                  void model.memberForm.run(
                    { kind: "removeMember", spaceId: props.spaceId, userId: target.userId, ...(target.block ? { block: true } : {}) },
                    "remove them",
                  )
                }}
              >
                {removing.block ? "Block and Remove" : "Remove"}
              </Button>
              <Button onClick={() => setRemoving(undefined)}>Cancel</Button>
            </div>
          ) : null}
        </section>
      ) : null}
      {members.length > 0 ? <GroupsSection session={props.session} spaceId={props.spaceId} members={members} canManage={canManage} /> : null}
      {members.length > 0 ? (
        <div {...stylex.props(styles.form, styles.secondaryForm)}>
          <ErrorText form={model.leaveForm} />
          <div {...stylex.props(styles.actions, styles.start)}>
            <Button variant="destructive" onClick={() => void leave()} disabled={leaving}>
              {isOwner
                ? leaving
                  ? "Deleting…"
                  : confirmLeave
                    ? "Delete for Everyone"
                    : "Delete Space…"
                : leaving
                  ? "Leaving…"
                  : confirmLeave
                    ? "Leave for Good"
                    : "Leave Space…"}
            </Button>
            {confirmLeave && !leaving ? <Button onClick={() => setConfirmLeave(false)}>Cancel</Button> : null}
          </div>
          {confirmLeave ? (
            <p {...stylex.props(styles.description)}>
              {isOwner
                ? "The space and all its threads are deleted for everyone in it. This can't be undone."
                : "You lose its threads until someone invites you again."}
            </p>
          ) : null}
        </div>
      ) : null}
    </Page>
  )
}

// ---------------------------------------------------------------------------
// A person's profile

export function UserPane(props: Common & { userId: UserID }) {
  const profile = useModel(() => new UserProfile(props.session, props.userId), [props.session, props.userId])
  const form = useModel(() => new ActionForm(props.session), [props.session])
  const user = useSignal(profile.user)
  const busy = useSignal(form.busy)
  const name = user ? userDisplayName(user) : ""
  const isMe = props.userId === props.session.userId
  const message = async () => {
    const outcome = await form.run({ kind: "openDirectChat", userId: props.userId }, "open the chat")
    const chatId = outcome?.created?.chatId
    if (chatId !== undefined) props.session.workspace.replace({ kind: "chat", chatId })
  }
  return (
    <Page title="">
      <div {...stylex.props(styles.profile)}>
        {user ? <Avatar name={name} seed={userAvatarSeed(user)} src={user.photoUrl} size="large" label={`${name}'s photo`} /> : null}
        <h1 dir="auto" {...stylex.props(styles.title)}>
          {name}
        </h1>
        {user?.username ? (
          <p dir="auto" {...stylex.props(styles.description)}>
            @{user.username}
          </p>
        ) : null}
        <ErrorText form={form} />
        {isMe ? null : (
          <Button variant="primary" onClick={() => void message()} disabled={busy}>
            {busy ? "Opening…" : "Send Message"}
          </Button>
        )}
      </div>
    </Page>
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
  const list = useModel(() => new DeviceList(props.session), [props.session])
  const sessions = useSignal(list.sessions)
  const revoking = useSignal(list.revoking)
  const loading = useSignal(list.form.busy)
  return (
    <div {...stylex.props(styles.form)}>
      <ErrorText form={list.form} />
      {sessions === undefined ? (
        loading ? (
          <p {...stylex.props(styles.description)}>Loading devices…</p>
        ) : (
          <div {...stylex.props(styles.actions, styles.start)}>
            <Button size="small" onClick={() => void list.load()}>
              Show Devices
            </Button>
          </div>
        )
      ) : (
        <ul {...stylex.props(styles.memberList)}>
          {sessions.map((device) => {
            const place = [device.city, device.country].filter(Boolean).join(", ")
            const when = new Date(device.lastActiveAt * 1000).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })
            return (
              <li key={device.id} {...stylex.props(styles.deviceRow)}>
                <span {...stylex.props(styles.memberName)}>
                  <span dir="auto">{device.deviceName ?? clientLabel(device.clientType)}</span>
                  <span {...stylex.props(styles.description)}>
                    {" · "}
                    {device.current ? "This device" : `${clientLabel(device.clientType)}${place ? `, ${place}` : ""} · ${when}`}
                  </span>
                </span>
                {device.current ? null : (
                  <Button size="small" variant="destructive" disabled={revoking !== undefined} onClick={() => void list.signOut(device.id)}>
                    {revoking === device.id ? "Signing Out…" : "Sign Out"}
                  </Button>
                )}
              </li>
            )
          })}
        </ul>
      )}
    </div>
  )
}

// ---------------------------------------------------------------------------
// Thread settings (chat info): rename, emoji, delete

export function ThreadSettings(props: Common & { chatId: ChatID; title: string; emoji?: string | undefined }) {
  const form = useModel(() => new ActionForm(props.session), [props.session])
  const remove = useModel(() => new ActionForm(props.session), [props.session])
  const busy = useSignal(form.busy)
  const done = useSignal(form.done)
  const deleting = useSignal(remove.busy)
  // View-local: the delete button asks once before it deletes.
  const [confirming, setConfirming] = useState(false)
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const element = event.currentTarget
    const title = value(element, "title").trim()
    if (!title) return form.fail("Give the thread a title.")
    const emoji = value(element, "emoji").trim()
    await form.run({ kind: "updateChatInfo", chatId: props.chatId, title, emoji }, "rename the thread")
  }
  const destroy = async () => {
    if (!confirming) {
      setConfirming(true)
      return
    }
    const outcome = await remove.run({ kind: "deleteChat", chatId: props.chatId }, "delete the thread")
    setConfirming(false)
    if (!outcome) return
    // Every pane on the deleted thread (its chat, its info) goes back to nothing.
    const workspace = props.session.workspace
    for (const pane of workspace.panes.peek()) {
      const destination = pane.entries[pane.index]?.destination
      if (destination && "chatId" in destination && destination.chatId === props.chatId) {
        workspace.replace({ kind: "empty" }, pane.id)
      }
    }
  }
  return (
    <>
      <form key={`${props.title}:${props.emoji ?? ""}`} onSubmit={(event) => void submit(event)} {...stylex.props(styles.form, styles.secondaryForm)}>
        <h3 {...stylex.props(styles.subtitle)}>Thread</h3>
        <TextField label="Title" name="title" defaultValue={props.title} maxLength={200} autoComplete="off" disabled={busy} onInput={() => form.clearError()} />
        <TextField label="Emoji" name="emoji" defaultValue={props.emoji ?? ""} maxLength={8} autoComplete="off" disabled={busy} style={styles.short} />
        <ErrorText form={form} />
        <div {...stylex.props(styles.actions, styles.start)}>
          <Button type="submit" disabled={busy}>
            {busy ? "Saving…" : "Save"}
          </Button>
          {done ? <span role="status" {...stylex.props(styles.description)}>Saved</span> : null}
        </div>
      </form>
      <ThreadPlacementForm session={props.session} chatId={props.chatId} />
      <div {...stylex.props(styles.form, styles.secondaryForm)}>
        <ErrorText form={remove} />
        <div {...stylex.props(styles.actions, styles.start)}>
          <Button variant="destructive" onClick={() => void destroy()} disabled={deleting}>
            {deleting ? "Deleting…" : confirming ? "Delete for Everyone" : "Delete Thread…"}
          </Button>
          {confirming && !deleting ? (
            <Button onClick={() => setConfirming(false)}>Cancel</Button>
          ) : null}
        </div>
        {confirming ? <p {...stylex.props(styles.description)}>The thread and its messages are deleted for everyone. This can't be undone.</p> : null}
      </div>
    </>
  )
}

/** Public or private, and which space (or Home): the Mac's thread visibility and Move Thread. */
function ThreadPlacementForm(props: Common & { chatId: ChatID }) {
  const model = useModel(() => new ThreadPlacement(props.session, props.chatId), [props.session, props.chatId])
  const chat = useSignal(model.chat)
  const spaces = useSignal(model.spaces.spaces)
  const busy = useSignal(model.form.busy)
  const spaceMembers = useSignal(chat?.spaceId !== undefined ? model.spaceMembers(chat.spaceId) : noMembers)
  // View-local: choosing who keeps a thread made private; Make Public asking once.
  const [choosing, setChoosing] = useState(false)
  const [confirmPublic, setConfirmPublic] = useState(false)
  if (!chat || chat.peerUserId !== undefined) return null
  const current = chat.spaceId
  const space = spaces.find((row) => row.id === current)
  // The server lets the thread's creator or the space's admins change these.
  const me = props.session.userId
  const role = spaceMembers.find(({ member }) => member.userId === me)?.member.role
  if (chat.createdBy !== me && role !== "owner" && role !== "admin") return null
  // Moves go between Home and a space, not from one space to another (the server's rule).
  const targets = current !== undefined ? spaces.filter((row) => row.id === current) : spaces
  if (choosing && current !== undefined) {
    return (
      <PrivateMembersForm
        model={model}
        spaceId={current}
        me={props.session.userId}
        onDone={() => setChoosing(false)}
      />
    )
  }
  return (
    <form
      key={`${current ?? "home"}:${spaces.length}`}
      onSubmit={(event) => {
        event.preventDefault()
        const target = value(event.currentTarget, "space")
        void model.move(target === "home" ? undefined : (target as SpaceID))
      }}
      {...stylex.props(styles.form, styles.secondaryForm)}
    >
      <h3 {...stylex.props(styles.subtitle)}>Visibility and Place</h3>
      {current !== undefined ? (
        <div {...stylex.props(styles.actions, styles.start)}>
          <p {...stylex.props(styles.description)}>
            {chat.isPublic ? `Public: everyone in ${space?.name ?? "the space"} can see it.` : "Private: only the people in it can see it."}
          </p>
          {chat.isPublic ? (
            <Button disabled={busy} onClick={() => setChoosing(true)}>
              Make Private…
            </Button>
          ) : (
            <Button
              disabled={busy}
              onClick={() => {
                // Asks once: a public thread drops guests and people outside the space.
                if (!confirmPublic) {
                  setConfirmPublic(true)
                  return
                }
                setConfirmPublic(false)
                void model.makePublic()
              }}
            >
              {confirmPublic ? "Make Public for the Space" : "Make Public…"}
            </Button>
          )}
        </div>
      ) : (
        <p {...stylex.props(styles.description)}>In Home: only the people in it can see it.</p>
      )}
      {chat.isPublic ? (
        // The server moves private threads only.
        <p {...stylex.props(styles.description)}>Make it private to move it to Home.</p>
      ) : (
        <>
          <label {...stylex.props(styles.description)}>
            Move to{" "}
            <select name="space" defaultValue={current ?? "home"} disabled={busy}>
              <option value="home">Home</option>
              {targets.map((row) => (
                <option key={row.id} value={row.id}>
                  {row.name}
                </option>
              ))}
            </select>
          </label>
          <div {...stylex.props(styles.actions, styles.start)}>
            <Button type="submit" disabled={busy}>
              {busy ? "Saving…" : "Move"}
            </Button>
          </div>
        </>
      )}
      <ErrorText form={model.form} />
    </form>
  )
}

type SpaceMemberEntry = { member: MemberRow; user: UserRow | undefined }

/** A destructive button's second click counts only after this long (not the same double click). */
const CONFIRM_DELAY_MS = 400

const noMembers = { get: () => [] as readonly SpaceMemberEntry[], peek: () => [] as readonly SpaceMemberEntry[] }

/** The space's user groups: everyone sees them; admins and the owner create, edit and delete them. */
function GroupsSection(props: Common & { spaceId: SpaceID; members: readonly SpaceMemberEntry[]; canManage: boolean }) {
  const model = useModel(() => new SpaceGroups(props.session, props.spaceId), [props.session, props.spaceId])
  const groups = useSignal(model.groups)
  const busy = useSignal(model.form.busy)
  // View-local: the group being edited ("new" for a new one), and which group's delete waits for its
  // second click (and since when: a double click must not count as both).
  const [editing, setEditing] = useState<string | undefined>(undefined)
  const [armed, setArmed] = useState<{ groupId: string; at: number } | undefined>(undefined)
  if (groups.length === 0 && !props.canManage) return null
  const group = editing && editing !== "new" ? groups.find((row) => row.id === editing) : undefined
  if (editing && props.canManage) {
    return (
      <form
        key={editing}
        onSubmit={(event) => {
          event.preventDefault()
          const data = new FormData(event.currentTarget)
          const name = String(data.get("name") ?? "")
          // People in the group the list does not show (not loaded) stay in it.
          const shown = new Set(props.members.map(({ member }) => member.userId))
          const hidden = (group?.userIds ?? []).filter((userId) => !shown.has(userId))
          const userIds = [...hidden, ...(data.getAll("member").map(String) as UserID[])]
          void model.save(group?.id, name, userIds).then((saved) => {
            if (saved) setEditing(undefined)
          })
        }}
        {...stylex.props(styles.form, styles.secondaryForm)}
      >
        <h2 {...stylex.props(styles.subtitle)}>{group ? "Edit Group" : "New Group"}</h2>
        <TextField label="Name" name="name" defaultValue={group?.name ?? ""} maxLength={100} autoComplete="off" disabled={busy} />
        <ul {...stylex.props(styles.memberList)}>
          {props.members.map(({ member, user }) => {
            const name = user ? userDisplayName(user) : "Member"
            return (
              <li key={member.id}>
                <label {...stylex.props(styles.memberRow)}>
                  <input type="checkbox" name="member" value={member.userId} defaultChecked={group?.userIds.includes(member.userId) ?? false} />
                  <Avatar name={name} seed={user ? userAvatarSeed(user) : member.userId} src={user?.photoUrl} size="small" />
                  <span dir="auto" {...stylex.props(styles.memberName)}>
                    {name}
                  </span>
                </label>
              </li>
            )
          })}
        </ul>
        <ErrorText form={model.form} />
        <div {...stylex.props(styles.actions, styles.start)}>
          <Button type="submit" variant="primary" disabled={busy}>
            {busy ? "Saving…" : group ? "Save" : "Create Group"}
          </Button>
          <Button
            onClick={() => {
              setArmed(undefined)
              setEditing(undefined)
            }}
            disabled={busy}
          >
            Cancel
          </Button>
          {group ? (
            <Button
              variant="destructive"
              disabled={busy}
              onClick={() => {
                if (armed?.groupId !== group.id) {
                  setArmed({ groupId: group.id, at: Date.now() })
                  return
                }
                if (Date.now() - armed.at < CONFIRM_DELAY_MS) return
                setArmed(undefined)
                void model.remove(group.id).then((removed) => {
                  if (removed) setEditing(undefined)
                })
              }}
            >
              {armed?.groupId === group.id ? "Delete for Everyone" : "Delete Group…"}
            </Button>
          ) : null}
        </div>
      </form>
    )
  }
  return (
    <section {...stylex.props(styles.form, styles.secondaryForm)}>
      <h2 {...stylex.props(styles.subtitle)}>Groups ({groups.length})</h2>
      <p {...stylex.props(styles.description)}>Mention a group to reach everyone in it, or add it to a thread.</p>
      <ul {...stylex.props(styles.memberList)}>
        {groups.map((row) => (
          <li key={row.id} {...stylex.props(styles.memberItem)}>
            <span {...stylex.props(styles.memberRow)}>
              <span dir="auto" {...stylex.props(styles.memberName)}>
                @{row.name}
              </span>
              <span {...stylex.props(styles.description)}>
                {row.memberCount === 1 ? "1 person" : `${row.memberCount} people`}
              </span>
            </span>
            {props.canManage ? (
              <Button size="small" onClick={() => setEditing(row.id)}>
                Edit
              </Button>
            ) : null}
          </li>
        ))}
      </ul>
      {props.canManage ? (
        <div {...stylex.props(styles.actions, styles.start)}>
          <Button onClick={() => setEditing("new")}>New Group…</Button>
        </div>
      ) : null}
    </section>
  )
}

/** Who keeps a thread made private (Mac `ChatVisibilityParticipantsSheet`): the space's members, the viewer always in. */
function PrivateMembersForm(props: { model: ThreadPlacement; spaceId: SpaceID; me: UserID; onDone: () => void }) {
  const members = useSignal(props.model.spaceMembers(props.spaceId))
  const busy = useSignal(props.model.form.busy)
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault()
        const data = new FormData(event.currentTarget)
        const picked = data.getAll("member").map(String) as UserID[]
        void props.model.makePrivate([...new Set([props.me, ...picked])]).then((outcome) => {
          if (outcome) props.onDone()
        })
      }}
      {...stylex.props(styles.form, styles.secondaryForm)}
    >
      <h3 {...stylex.props(styles.subtitle)}>Who keeps this thread?</h3>
      <p {...stylex.props(styles.description)}>Only the people you choose see a private thread.</p>
      <ul {...stylex.props(styles.memberList)}>
        {members.map(({ member, user }) => {
          const name = user ? userDisplayName(user) : "Member"
          const self = member.userId === props.me
          return (
            <li key={member.id}>
              <label {...stylex.props(styles.memberRow)}>
                <input
                  type="checkbox"
                  name="member"
                  value={member.userId}
                  // Everyone who sees it now is kept unless unchecked.
                  defaultChecked={self || props.model.participants.length === 0 || props.model.participants.includes(member.userId)}
                  disabled={self}
                />
                <Avatar name={name} seed={user ? userAvatarSeed(user) : member.userId} src={user?.photoUrl} size="small" />
                <span dir="auto" {...stylex.props(styles.memberName)}>
                  {self ? `${name} (you)` : name}
                </span>
              </label>
            </li>
          )
        })}
      </ul>
      <ErrorText form={props.model.form} />
      <div {...stylex.props(styles.actions, styles.start)}>
        <Button type="submit" variant="primary" disabled={busy}>
          {busy ? "Saving…" : "Make Private"}
        </Button>
        <Button onClick={props.onDone} disabled={busy}>
          Cancel
        </Button>
      </div>
    </form>
  )
}

// ---------------------------------------------------------------------------
// Bots (Settings > Account)

/** Your bots (Mac Settings > Bots): New Bot, and per bot Show Token, Replace Token and Delete. */
export function BotsSection(props: Common) {
  const model = useModel(() => new BotList(props.session), [props.session])
  const bots = useSignal(model.bots)
  const token = useSignal(model.token)
  const busy = useSignal(model.form.busy)
  // View-local: the new-bot form open, and a destructive action waiting for its second click.
  const [creating, setCreating] = useState(false)
  // The bot whose name and username are being edited.
  const [editing, setEditing] = useState<UserID | undefined>(undefined)
  const [armed, setArmed] = useState<{ id: string; at: number } | undefined>(undefined)
  const confirm = (id: string, run: () => void) => {
    if (armed?.id !== id) {
      setArmed({ id, at: Date.now() })
      return
    }
    if (Date.now() - armed.at < CONFIRM_DELAY_MS) return
    setArmed(undefined)
    run()
  }
  return (
    <div {...stylex.props(styles.form)}>
      {bots === undefined ? <p {...stylex.props(styles.description)}>Loading your bots…</p> : null}
      {bots?.length === 0 ? <p {...stylex.props(styles.description)}>You have no bots yet.</p> : null}
      <ul {...stylex.props(styles.memberList)}>
        {(bots ?? []).map((bot) => (
          <li key={bot.userId} {...stylex.props(styles.botItem)}>
            <div {...stylex.props(styles.memberItem)}>
              <span {...stylex.props(styles.memberRow)}>
                <BotAvatar session={props.session} userId={bot.userId} name={bot.name} />
                <span dir="auto" {...stylex.props(styles.memberName)}>
                  {bot.name}
                </span>
                {bot.username ? <span {...stylex.props(styles.description)}>@{bot.username}</span> : null}
              </span>
            </div>
            {token?.botUserId === bot.userId ? (
              <div {...stylex.props(styles.actions, styles.start)}>
                <code {...stylex.props(styles.token)}>{token.token}</code>
                <Button
                  size="small"
                  onClick={() =>
                    void writeClipboardText({ clipboard: navigator.clipboard, document: document as unknown as ClipboardDocument }, token.token)
                  }
                >
                  Copy
                </Button>
                <Button size="small" onClick={() => model.hideToken()}>
                  Hide Token
                </Button>
              </div>
            ) : null}
            {editing === bot.userId ? (
              <form
                onSubmit={(event) => {
                  event.preventDefault()
                  const element = event.currentTarget
                  void model.update(bot.userId, value(element, "name"), value(element, "username")).then((saved) => {
                    if (saved) setEditing(undefined)
                  })
                }}
                {...stylex.props(styles.form)}
              >
                <TextField label="Bot Name" name="name" defaultValue={bot.name} maxLength={64} autoComplete="off" disabled={busy} />
                <TextField label="Username" name="username" defaultValue={bot.username ?? ""} maxLength={40} autoComplete="off" disabled={busy} />
                <div {...stylex.props(styles.actions, styles.start)}>
                  <Button type="submit" variant="primary" disabled={busy}>
                    {busy ? "Saving…" : "Save"}
                  </Button>
                  <Button
                    disabled={busy}
                    onClick={() =>
                      void pickFiles(document as unknown as PickFilesDocument, { accept: "image/jpeg,image/png,image/webp,image/heic,image/gif" }).then(
                        ([file]) => (file ? model.setPhoto(bot.userId, file) : undefined),
                      )
                    }
                  >
                    Change Photo…
                  </Button>
                  <Button disabled={busy} onClick={() => setEditing(undefined)}>
                    Cancel
                  </Button>
                </div>
              </form>
            ) : null}
            <div {...stylex.props(styles.actions, styles.start)}>
              {editing !== bot.userId ? (
                <Button size="small" disabled={busy} onClick={() => setEditing(bot.userId)}>
                  Edit…
                </Button>
              ) : null}
              <Button size="small" disabled={busy} onClick={() => void model.reveal(bot.userId)}>
                Show Token
              </Button>
              <Button size="small" disabled={busy} onClick={() => confirm(`rotate:${bot.userId}`, () => void model.reveal(bot.userId, true))}>
                {armed?.id === `rotate:${bot.userId}` ? "Replace for Good" : "Replace Token…"}
              </Button>
              <Button
                size="small"
                variant="destructive"
                disabled={busy}
                onClick={() => confirm(`delete:${bot.userId}`, () => void model.remove(bot.userId))}
              >
                {armed?.id === `delete:${bot.userId}` ? "Delete for Good" : "Delete…"}
              </Button>
            </div>
            {armed?.id === `rotate:${bot.userId}` ? (
              <p {...stylex.props(styles.description)}>The old token stops working; anything using it needs the new one.</p>
            ) : null}
            {armed?.id === `delete:${bot.userId}` ? (
              <p {...stylex.props(styles.description)}>Its token is revoked; its messages stay in their chats.</p>
            ) : null}
          </li>
        ))}
      </ul>
      {creating ? (
        <form
          onSubmit={(event) => {
            event.preventDefault()
            const element = event.currentTarget
            void model.create(value(element, "name"), value(element, "username")).then((made) => {
              if (made) setCreating(false)
            })
          }}
          {...stylex.props(styles.form)}
        >
          <TextField label="Bot Name" name="name" maxLength={64} autoComplete="off" disabled={busy} />
          <TextField label="Username" name="username" placeholder="username_bot" maxLength={40} autoComplete="off" disabled={busy} />
          <p {...stylex.props(styles.description)}>Usernames end with “bot” and are not case-sensitive.</p>
          <div {...stylex.props(styles.actions, styles.start)}>
            <Button type="submit" variant="primary" disabled={busy}>
              {busy ? "Creating…" : "Create Bot"}
            </Button>
            <Button onClick={() => setCreating(false)} disabled={busy}>
              Cancel
            </Button>
          </div>
        </form>
      ) : (
        <div {...stylex.props(styles.actions, styles.start)}>
          <Button onClick={() => setCreating(true)}>New Bot…</Button>
        </div>
      )}
      <ErrorText form={model.form} />
    </div>
  )
}

/** A bot's picture: its user row's photo (asked for while shown), else initials. */
function BotAvatar(props: { session: AccountSession; userId: UserID; name: string }) {
  const user = useModel(() => new SubscribedUser(props.session, props.userId), [props.session, props.userId])
  const row = useSignal(user.row)
  return <Avatar name={props.name} seed={props.userId} src={row?.photoUrl} size="small" />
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
  const form = useModel(() => new ActionForm(props.session), [props.session])
  const photo = useModel(() => new ActionForm(props.session), [props.session])
  const me = useSignal(props.session.me)
  const busy = useSignal(form.busy)
  const uploading = useSignal(photo.busy)
  const changePhoto = async () => {
    const [file] = await pickFiles(document as unknown as PickFilesDocument, { accept: "image/jpeg,image/png,image/webp,image/heic,image/gif" })
    if (!file) return
    await photo.run({ kind: "setProfilePhoto", file, fileName: file.name, mimeType: file.type || "image/jpeg" }, "change your photo")
  }
  const done = useSignal(form.done)
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const element = event.currentTarget
    const firstName = value(element, "firstName").trim()
    if (!firstName) return form.fail("Enter a first name.")
    const lastName = value(element, "lastName").trim()
    const username = value(element, "username").trim().replace(/^@/, "")
    const outcome = await form.run(
      {
        kind: "updateProfile",
        firstName,
        lastName,
        ...(username && username !== (me?.username ?? "") ? { username } : {}),
      },
      "save your profile",
    )
    void outcome
  }
  if (!me) return null
  return (
    <form key={me.id} onSubmit={(event) => void submit(event)} {...stylex.props(styles.form)}>
      <div {...stylex.props(styles.actions, styles.start)}>
        <Button onClick={() => void changePhoto()} disabled={uploading}>
          {uploading ? "Uploading Photo…" : "Change Photo…"}
        </Button>
      </div>
      <ErrorText form={photo} />
      <TextField label="First name" name="firstName" defaultValue={me.firstName ?? ""} maxLength={64} autoComplete="given-name" disabled={busy} onInput={() => form.clearError()} />
      <TextField label="Last name" name="lastName" defaultValue={me.lastName ?? ""} maxLength={64} autoComplete="family-name" disabled={busy} />
      <TextField
        label="Username"
        name="username"
        defaultValue={me.username ?? ""}
        maxLength={64}
        autoComplete="username"
        autoCapitalize="off"
        spellCheck={false}
        dir="ltr"
        disabled={busy}
        onInput={() => form.clearError()}
      />
      <ErrorText form={form} />
      <div {...stylex.props(styles.actions)}>
        {done ? <span role="status" {...stylex.props(styles.description)}>Saved</span> : null}
        <Button type="submit" variant="primary" disabled={busy}>
          {busy ? "Saving…" : "Save"}
        </Button>
      </div>
    </form>
  )
}

const styles = stylex.create({
  page: {
    blockSize: "100%",
    overflow: "auto",
    backgroundColor: color.windowBackground,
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
  short: { maxInlineSize: 160 },
  field: { display: "flex", flexDirection: "column", gap: space.xs },
  label: { fontSize: font.sizeCallout, fontWeight: font.weightMedium, color: color.label },
  select: {
    blockSize: 30,
    paddingInline: space.sm,
    borderRadius: radius.control,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: color.controlBorder,
    backgroundColor: color.control,
    color: color.label,
    fontFamily: font.familySystem,
    fontSize: font.sizeBody,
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
  memberName: { flexGrow: 1, minInlineSize: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" },
  profile: { display: "flex", flexDirection: "column", alignItems: "center", gap: space.md, textAlign: "center" },
})
