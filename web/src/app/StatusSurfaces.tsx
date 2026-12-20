/**
 * What the window has to say while it works (`status.ts` decides): one quiet
 * line above the sidebar's buttons, as on the Mac. Offline, catching up, a
 * chat that stopped updating (with Try Again), storage. The full-pane
 * screens (`StatusScreen.tsx`) and the update affordance (`UpdateButton.tsx`)
 * are chunks of their own.
 */

import { Button } from "@inline/ui/solid"
import { color } from "@inline/ui/tokens/color.stylex"
import { font } from "@inline/ui/tokens/font.stylex"
import { space } from "@inline/ui/tokens/space.stylex"
import * as stylex from "@stylexjs/stylex"
import { Show } from "solid-js"
import type { ShellModel } from "./shell-model"
import { sidebarNotice } from "./status"

export function SidebarStatus(props: { shell: ShellModel }) {
  const notice = () => {
    const { health } = props.shell.session
    return sidebarNotice(props.shell.surface.get(), props.shell.session.connection.get(), health.get())
  }
  return (
    // Always here, so a change is announced; empty, it takes no room.
    <div role="status" {...stylex.attrs(styles.region)}>
      <Show when={notice()}>
        {(shown) => (
          <div title={shown().detail} {...stylex.attrs(styles.line)}>
            <span {...stylex.attrs(styles.text)}>{shown().text}</span>
            <Show when={shown().retry}>
              <Button size="small" variant="plain" onClick={() => void props.shell.session.retrySync()}>
                Try Again
              </Button>
            </Show>
          </div>
        )}
      </Show>
    </div>
  )
}

const styles = stylex.create({
  region: { flexShrink: 0 },
  line: {
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    gap: space.sm,
    minBlockSize: "22px",
    paddingInline: space.lg,
    color: color.secondaryLabel,
    fontFamily: font.familySystem,
    fontSize: font.sizeSubheadline,
  },
  text: {
    minInlineSize: 0,
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
  },
})
