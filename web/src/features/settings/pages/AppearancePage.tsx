/**
 * Appearance: the kit's controls in the Mac page's order and wording
 * (Appearance, Sidebar, Messages, Chat Layout), with a sample of what they
 * change: no chat is beside them here. The compact toolbar is left out until
 * the web views honor it.
 */

import type { AppearanceController, MessageStyle, UnreadBadgeStyle } from "@inline/ui/theme"
import {
  AppearanceSwitch,
  LineSpacingControl,
  MessageFontControl,
  SegmentedControl,
  type SegmentOption,
  SidebarItemSizeControl,
  TextSizeStepper,
  ThemeSwatchGrid,
} from "@inline/ui/solid"
import { Row, Section, SettingSwitch } from "../Rows"
import { MessageSample, SidebarSample } from "../samples"
import type { SettingsModel } from "../settings-model"

const BADGE_OPTIONS: readonly SegmentOption<UnreadBadgeStyle>[] = [
  { value: "dot", label: "Dot" },
  { value: "numbered", label: "Numbered" },
]

const STYLE_OPTIONS: readonly SegmentOption<MessageStyle>[] = [
  { value: "bubble", label: "Bubble" },
  { value: "minimal", label: "Minimal" },
]

export function AppearancePage(props: { model: SettingsModel; appearance: AppearanceController }) {
  return (
    <>
      <Section>
        <Row model={props.model} item="appearance" control={() => <AppearanceSwitch controller={props.appearance} />} />
        <Row model={props.model} item="theme" stacked control={() => <ThemeSwatchGrid controller={props.appearance} />} />
      </Section>

      <Section title="Sidebar">
        <SidebarSample appearance={props.appearance} />
        <Row model={props.model} item="sidebarItemSize" control={() => <SidebarItemSizeControl controller={props.appearance} />} />
        <Row
          model={props.model}
          item="unreadBadgeStyle"
          description="How chats with unread messages are marked."
          control={() => (
            <SegmentedControl
              label="Unread Badge Style"
              options={BADGE_OPTIONS}
              value={props.appearance.unreadBadgeStyle.get()}
              onChange={(value) => props.appearance.setUnreadBadgeStyle(value)}
            />
          )}
        />
      </Section>

      <Section title="Messages">
        <MessageSample appearance={props.appearance} />
        <Row
          model={props.model}
          item="messageStyle"
          description="Choose how messages are arranged in chats."
          control={() => (
            <SegmentedControl
              label="Message Style"
              options={STYLE_OPTIONS}
              value={props.appearance.messageStyle.get()}
              onChange={(value) => props.appearance.setMessageStyle(value)}
            />
          )}
        />
        <Row model={props.model} item="fonts" control={() => <MessageFontControl controller={props.appearance} />} />
        <Row model={props.model} item="fontSize" control={() => <TextSizeStepper controller={props.appearance} />} />
        <Row model={props.model} item="lineSpacing" stacked control={() => <LineSpacingControl controller={props.appearance} />} />
      </Section>

      <Section title="Chat Layout">
        <Row
          model={props.model}
          item="centeredChats"
          description="Keep messages and the composer in a centered column. Turn off to use the full chat width."
          control={(ids) => (
            <SettingSwitch value={props.appearance.centeredChats} onChange={(on) => props.appearance.setCenteredChats(on)} ids={ids} />
          )}
        />
      </Section>
    </>
  )
}
