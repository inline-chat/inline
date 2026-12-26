/** Active Sessions: this browser, and everywhere else the account is signed in. */

import { APP_VERSION_LABEL } from "../../../core/build"
import { Note, Row, RowAnchor, Section } from "../Rows"
import type { SettingsModel } from "../settings-model"
import type { SettingsAccount } from "../types"

export function SessionsPage(props: { model: SettingsModel; account: SettingsAccount }) {
  return (
    <>
      <Section>
        <Row
          model={props.model}
          item="thisDevice"
          description={props.account.deviceName.get()}
          control={() => <Note>Inline {APP_VERSION_LABEL}</Note>}
        />
      </Section>
      <Section title="Other Devices" note="Sign out anything you do not recognize.">
        <RowAnchor model={props.model} item="otherDevices">
          {props.account.sections.otherDevices()}
        </RowAnchor>
      </Section>
    </>
  )
}
