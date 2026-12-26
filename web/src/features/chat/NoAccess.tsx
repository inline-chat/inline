/**
 * What a pane shows for a chat the account cannot reach (Mac
 * `ChatUnavailableTitleBar` and `ChatLoadErrorView`): one it was removed
 * from, never was in, or that is gone. The server does not say which, so the
 * words lead with the common case, a private thread, and do not read like a
 * failure. Nothing here acts on the chat; Check Again asks whether the
 * account may see it by now. In the content chunk.
 */

import { Button } from "@inline/ui/solid"
import { color } from "@inline/ui/tokens/color.stylex"
import { font } from "@inline/ui/tokens/font.stylex"
import { radius } from "@inline/ui/tokens/radius.stylex"
import { space } from "@inline/ui/tokens/space.stylex"
import type { ChatModel } from "@inline/view/features"
import type { JSX } from "@solidjs/web"
import * as stylex from "@stylexjs/stylex"
import { TitleStrip } from "../../app/TitleStrip"

export const NO_ACCESS_TITLE = "Private Thread"

export function NoAccess(props: { chat: ChatModel; leading?: JSX.Element; trailing?: JSX.Element }) {
  const checking = () => props.chat.window.get().loading !== "none"
  return (
    <div {...stylex.attrs(styles.pane)}>
      <TitleStrip leading={props.leading} trailing={props.trailing}>
        <div {...stylex.attrs(styles.header)}>
          <span aria-hidden="true" {...stylex.attrs(styles.picture)}>
            <LockIcon size={14} filled />
          </span>
          <div {...stylex.attrs(styles.lines)}>
            <h1 {...stylex.attrs(styles.line, styles.name)}>{NO_ACCESS_TITLE}</h1>
            <p {...stylex.attrs(styles.line, styles.subtitle)}>No access</p>
          </div>
        </div>
      </TitleStrip>
      <div role="status" {...stylex.attrs(styles.body)}>
        <span aria-hidden="true" {...stylex.attrs(styles.icon)}>
          <LockIcon size={36} />
        </span>
        <p {...stylex.attrs(styles.title)}>{NO_ACCESS_TITLE}</p>
        <p {...stylex.attrs(styles.text)}>
          You don't have access to this thread.
          <br />
          Ask someone in it to add you.
        </p>
        <Button
          variant="plain"
          size="small"
          aria-busy={checking() ? "true" : undefined}
          onClick={() => {
            if (!checking()) props.chat.ensureLatest()
          }}
          style={[styles.check, checking() && styles.checking]}
        >
          Check Again
        </Button>
      </div>
    </div>
  )
}

function LockIcon(props: { size: number; filled?: boolean }) {
  return (
    <svg width={props.size} height={props.size} viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <rect x="3.25" y="7" width="9.5" height="7" rx="1.7" stroke="currentColor" stroke-width="1.1" fill={props.filled ? "currentColor" : "none"} />
      <path d="M5.25 7V4.75a2.75 2.75 0 0 1 5.5 0V7" stroke="currentColor" stroke-width="1.1" />
    </svg>
  )
}

const styles = stylex.create({
  pane: {
    display: "flex",
    flexDirection: "column",
    blockSize: "100%",
    minBlockSize: 0,
    backgroundColor: color.windowBackground,
    fontFamily: font.familySystem,
  },
  // The chat header's shape: a 30 px picture, 8 px, two lines.
  header: { display: "flex", alignItems: "center", gap: "8px", minInlineSize: 0 },
  picture: {
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
    inlineSize: "30px",
    blockSize: "30px",
    borderRadius: radius.pill,
    color: color.secondaryLabel,
    backgroundColor: `color-mix(in srgb, ${color.label} 7%, transparent)`,
  },
  lines: { display: "flex", flexDirection: "column", justifyContent: "center", minInlineSize: 0, textAlign: "start" },
  line: { margin: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", lineHeight: font.lineHeightTight },
  name: { color: color.label, fontSize: font.sizeHeadline, fontWeight: font.weightSemibold },
  subtitle: { color: color.secondaryLabel, fontSize: font.sizeSubheadline },
  body: {
    display: "flex",
    flexDirection: "column",
    alignItems: "center",
    justifyContent: "center",
    flexGrow: 1,
    minBlockSize: 0,
    padding: space.xxl,
    // Centered in the pane, not in what the title strip leaves of it.
    paddingBlockEnd: "66px",
    overflow: "auto",
    textAlign: "center",
  },
  icon: { display: "inline-flex", color: color.secondaryLabel },
  title: { margin: 0, marginBlockStart: space.md, color: color.label, fontSize: font.sizeTitle2, fontWeight: font.weightBold, lineHeight: font.lineHeightTight },
  text: { margin: 0, marginBlockStart: space.sm, color: color.secondaryLabel, fontSize: font.sizeBody, lineHeight: font.lineHeightBody },
  check: { marginBlockStart: space.lg, color: color.link },
  checking: { opacity: 0.45 },
})
