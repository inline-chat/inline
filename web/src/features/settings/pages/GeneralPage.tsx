/** General: how messages are sent, spelling, and where reply threads open. */

import type { Platform } from "@inline/platform"
import { SegmentedControl } from "@inline/ui/solid"
import { sendKeyDescription, sendKeyOptions } from "../format"
import type { PreferencesStore } from "../preferences"
import { Row, Section, SettingSwitch } from "../Rows"
import type { SettingsModel } from "../settings-model"

export function GeneralPage(props: { model: SettingsModel; preferences: PreferencesStore; platform: Platform }) {
  const sendKey = () => props.preferences.sendKey.get()
  return (
    <>
      <Section title="Writing">
        <Row
          model={props.model}
          item="sendMessages"
          description={sendKeyDescription(sendKey(), props.platform.info.os)}
          control={() => (
            <SegmentedControl
              label="Send Messages"
              options={sendKeyOptions(props.platform.info.os)}
              value={sendKey()}
              onChange={(value) => props.preferences.set("sendKey", value)}
            />
          )}
        />
        <Row
          model={props.model}
          item="checkSpelling"
          description="Underline misspelled words while composing messages."
          control={(ids) => (
            <SettingSwitch value={props.preferences.spellCheck} onChange={(on) => props.preferences.set("spellCheck", on)} ids={ids} />
          )}
        />
      </Section>

      <Section title="Messages">
        <Row
          model={props.model}
          item="replyThreadsInSidePane"
          description="Keep the current chat visible when opening a reply thread."
          control={(ids) => (
            <SettingSwitch
              value={props.preferences.replyThreadsInSidePane}
              onChange={(on) => props.preferences.set("replyThreadsInSidePane", on)}
              ids={ids}
            />
          )}
        />
      </Section>
    </>
  )
}
