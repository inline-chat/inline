/** Account: the profile people see, the address it signs in with, and Sign Out with a plain warning about what it erases. */

import { createModel } from "@inline/reactive/solid"
import type { ReadSignal } from "@inline/reactive"
import { DialogController } from "@inline/ui"
import { Button, Dialog } from "@inline/ui/solid"
import { createSignal, Show } from "solid-js"
import { signOutWarning } from "../format"
import { Note, Row, RowAnchor, Section } from "../Rows"
import type { SettingsModel } from "../settings-model"
import type { SettingsAccount } from "../types"

export function AccountPage(props: { model: SettingsModel; account: SettingsAccount; pendingCount: ReadSignal<number> }) {
  const me = () => props.account.me.get()
  const dialog = createModel(() => new DialogController({ role: "alertdialog" }))
  // View-only: true while the sign-out the user confirmed is running.
  const [signingOut, setSigningOut] = createSignal(false)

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
      <Section note="Your profile is visible to people you chat with.">
        {/* One card with three things to search for: the row's own field gets the focus. */}
        <RowAnchor model={props.model} item="profile">
          <RowAnchor model={props.model} item="username">
            <RowAnchor model={props.model} item="bio">
              {props.account.sections.profile()}
            </RowAnchor>
          </RowAnchor>
        </RowAnchor>
      </Section>

      <Section>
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
        <Row
          model={props.model}
          item="signOut"
          description={props.account.deviceName.get()}
          control={(ids) => (
            <Button aria-describedby={ids.titleId} onClick={() => dialog.open()}>
              Sign Out…
            </Button>
          )}
        />
      </Section>

      <Dialog
        controller={dialog}
        title="Sign Out?"
        description={signOutWarning(props.pendingCount.get())}
        closeButton={false}
        footer={
          <>
            <Button onClick={() => dialog.close("button")} busy={signingOut()}>
              Cancel
            </Button>
            <Button variant="destructive" onClick={confirm} busy={signingOut()}>
              {signingOut() ? "Signing Out…" : "Sign Out"}
            </Button>
          </>
        }
      />
    </>
  )
}
