/** Account: who is signed in, this device, and Sign Out with a plain warning about what it erases. */

import { userAvatarSeed, userDisplayName } from "@inline/chat-ui"
import { createModel } from "@inline/reactive/solid"
import { DialogController } from "@inline/ui"
import { Avatar, Button, Dialog } from "@inline/ui/solid"
import { color } from "@inline/ui/tokens/color.stylex"
import { font } from "@inline/ui/tokens/font.stylex"
import { space } from "@inline/ui/tokens/space.stylex"
import * as stylex from "@stylexjs/stylex"
import { createSignal, Show } from "solid-js"
import { signOutWarning } from "../format"
import { Note, Row, RowAnchor, Section } from "../Rows"
import type { SettingsModel } from "../settings-model"
import type { SettingsAccount } from "../types"

export function AccountPage(props: { model: SettingsModel; account: SettingsAccount; pendingCount: number }) {
  const me = () => props.account.me.get()
  const dialog = createModel(() => new DialogController({ role: "alertdialog" }))
  // View-only: true while the sign-out the user confirmed is running.
  const [signingOut, setSigningOut] = createSignal(false)
  const name = () => userDisplayName(me())

  const confirm = () => {
    setSigningOut(true)
    void Promise.resolve()
      .then(() => props.account.signOut())
      .catch(() => undefined)
      .finally(() => {
        setSigningOut(false)
        dialog.close("action")
      })
  }

  return (
    <>
      <Section title="Profile">
        <Row model={props.model} item="profile">
          <Show when={me()} fallback={<Note>Loading your account…</Note>}>
            {(me) => (
              <div {...stylex.attrs(styles.profile)}>
                <Avatar name={name()} seed={userAvatarSeed(me())} src={me().photoUrl} transparent={me().photoTransparent} size="large" label={`${name()}'s photo`} />
                <div {...stylex.attrs(styles.names)}>
                  <span dir="auto" {...stylex.attrs(styles.name)}>
                    {name()}
                  </span>
                  <Show when={me().username}>
                    <span dir="auto" {...stylex.attrs(styles.secondary)}>
                      @{me().username}
                    </span>
                  </Show>
                </div>
              </div>
            )}
          </Show>
        </Row>
        <Show when={props.account.profileEditor}>
          <div {...stylex.attrs(styles.editor)}>{props.account.profileEditor}</div>
        </Show>
      </Section>

      <Section title="Account">
        <Row
          model={props.model}
          item="username"
          control={() => (
            <Note>
              <Show when={me()?.username} fallback="Not set">
                <span dir="auto">@{me()?.username}</span>
              </Show>
            </Note>
          )}
        />
        <Show when={me()?.email}>
          {(email) => (
            <Row
              model={props.model}
              item="email"
              control={() => (
                <Note>
                  <span dir="auto">{email()}</span>
                </Note>
              )}
            />
          )}
        </Show>
      </Section>

      <Section title="Session">
        <Row
          model={props.model}
          item="thisDevice"
          description={props.account.deviceName}
          control={(ids) => (
            <Button variant="destructive" aria-describedby={ids.titleId} onClick={() => dialog.open()}>
              Sign Out…
            </Button>
          )}
        />
      </Section>

      <Show when={props.account.bots}>
        <Section title="Bots">
          <RowAnchor model={props.model} item="bots">
            <div {...stylex.attrs(styles.editor)}>{props.account.bots}</div>
          </RowAnchor>
        </Section>
      </Show>

      <Show when={props.account.privacy}>
        {(privacy) => (
          <Section title="Privacy">
            <div {...stylex.attrs(styles.editor)}>
              <RowAnchor model={props.model} item="appearInGlobalSearch">
                {privacy().appearInGlobalSearch}
              </RowAnchor>
              <RowAnchor model={props.model} item="transcribeVoiceMessages">
                {privacy().transcribeVoiceMessages}
              </RowAnchor>
            </div>
          </Section>
        )}
      </Show>

      <Show when={props.account.devices}>
        <Section title="Devices">
          <RowAnchor model={props.model} item="devices">
            <div {...stylex.attrs(styles.editor)}>{props.account.devices}</div>
          </RowAnchor>
        </Section>
      </Show>

      <Dialog
        controller={dialog}
        title="Sign Out?"
        description={signOutWarning(props.pendingCount)}
        closeButton={false}
        footer={
          <>
            <Button onClick={() => dialog.close("button")} disabled={signingOut()}>
              Cancel
            </Button>
            <Button variant="destructive" onClick={confirm} disabled={signingOut()}>
              {signingOut() ? "Signing Out…" : "Sign Out"}
            </Button>
          </>
        }
      />
    </>
  )
}

const styles = stylex.create({
  profile: { display: "flex", alignItems: "center", gap: space.lg, paddingBlock: space.xs },
  editor: { paddingBlock: space.md, paddingInline: space.lg, maxInlineSize: 420 },
  names: { display: "flex", flexDirection: "column", gap: space.xxs, minInlineSize: 0 },
  name: { fontSize: font.sizeTitle3, fontWeight: font.weightSemibold, color: color.label },
  secondary: { fontSize: font.sizeCallout, color: color.secondaryLabel },
})
