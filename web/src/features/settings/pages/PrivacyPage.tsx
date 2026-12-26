/** Privacy, for the whole account: who finds you, who sees your local time, and voice transcription. */

import { Row, Section } from "../Rows"
import type { SettingsModel } from "../settings-model"
import type { SettingsAccount } from "../types"

export function PrivacyPage(props: { model: SettingsModel; sections: SettingsAccount["sections"] }) {
  return (
    <>
      <Section title="Discovery">
        <Row
          model={props.model}
          item="appearInGlobalSearch"
          description="Allow other people to find you by username in global search."
          control={props.sections.appearInGlobalSearch}
        />
      </Section>
      <Section title="Time Zone">
        <Row
          model={props.model}
          item="shareTimeZone"
          description="Who can see your local time in chats and on your profile."
          control={props.sections.shareTimeZone}
        />
      </Section>
      <Section title="Voice Messages">
        <Row
          model={props.model}
          item="transcribeVoiceMessages"
          description="Voice messages you send are transcribed by an AI service so people can read them. Turn this off to keep your recordings from being sent for transcription."
          control={props.sections.transcribeVoiceMessages}
        />
      </Section>
    </>
  )
}
