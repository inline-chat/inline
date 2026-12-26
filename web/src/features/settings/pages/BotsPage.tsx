/** Bots: the ones this account made. */

import type { JSX } from "@solidjs/web"
import { RowAnchor, Section } from "../Rows"
import type { SettingsModel } from "../settings-model"

export function BotsPage(props: { model: SettingsModel; bots: () => JSX.Element }) {
  return (
    <Section note="Bots post and answer in your chats. A program signs in as one with its token.">
      <RowAnchor model={props.model} item="bots">
        {props.bots()}
      </RowAnchor>
    </Section>
  )
}
