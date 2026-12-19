/**
 * Appearance: the kit's controls in the Mac page's order and wording
 * (Appearance, Sidebar, Message Text, Badges, Chat Layout). Message style and
 * the compact toolbar are left out until the web views honor them.
 */

import type { AppearanceController, UnreadBadgeStyle } from "@inline/ui/theme"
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
import type { SettingsModel } from "../settings-model"

const BADGE_OPTIONS: readonly SegmentOption<UnreadBadgeStyle>[] = [
  { value: "dot", label: "Dot" },
  { value: "numbered", label: "Numbered" },
]

export function AppearancePage(props: { model: SettingsModel; appearance: AppearanceController }) {
  return (
    <>
      <Section title="Appearance">
        <Row model={props.model} item="appearance" control={() => <AppearanceSwitch controller={props.appearance} />} />
        <Row model={props.model} item="theme" stacked control={() => <ThemeSwatchGrid controller={props.appearance} />} />
      </Section>

      <Section title="Sidebar">
        <Row model={props.model} item="sidebarItemSize" control={() => <SidebarItemSizeControl controller={props.appearance} />} />
      </Section>

      <Section title="Message Text">
        <Row model={props.model} item="fonts" control={() => <MessageFontControl controller={props.appearance} />} />
        <Row model={props.model} item="fontSize" control={() => <TextSizeStepper controller={props.appearance} />} />
        <Row model={props.model} item="lineSpacing" stacked control={() => <LineSpacingControl controller={props.appearance} />} />
      </Section>

      <Section title="Badges">
        <Row
          model={props.model}
          item="unreadBadgeStyle"
          description="How the sidebar marks chats with unread messages."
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
