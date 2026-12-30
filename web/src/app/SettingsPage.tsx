/**
 * Settings (`/settings/<page>`) in the window: it takes the place of the
 * sidebar and the panes, which wait in the workspace. Its body, model
 * included, is the settings chunk.
 */

import { attach, Contained } from "@inline/reactive/solid"
import { IconButton, sx } from "@inline/ui/solid"
import { color } from "@inline/ui/tokens/color.stylex"
import * as stylex from "@stylexjs/stylex"
import { Show } from "solid-js"
import { NowPlayingPlayer, roomForBar } from "../features/now-playing/NowPlayingPlayer"
import { ChunkPane } from "./ChunkPane"
import { focusOnce, focusWithoutScroll } from "./focus"
import { BackIcon } from "./icons"
import { Problem } from "./Problem"
import type { AppServices } from "./services"
import type { ShellModel } from "./shell-model"
import { SidebarStatus } from "./StatusSurfaces"
import { TitleStrip } from "./TitleStrip"

export function SettingsPage(props: { services: AppServices; shell: ShellModel }) {
  const back = () => <IconButton label="Back to Chats" icon={<BackIcon />} size="small" onClick={() => props.shell.leavePage()} />
  // The list at the page on screen, so that arrows work at once; without a list, the page.
  const frame = (element: HTMLElement) =>
    props.shell.registerPane(
      props.shell.session.workspace.focusedPaneId.peek(),
      () => focusWithoutScroll(element.querySelector<HTMLElement>('nav [aria-current="page"]')) || focusOnce(element.querySelector("main") ?? element),
    )
  // Settings has no sidebar of chats: the small player is above the foot of its own list, or on a phone under the strip.
  const bar = () => props.shell.narrow.get() && props.shell.nowPlaying.shown.get()
  const status = () => (
    <>
      <Show when={!props.shell.narrow.get()}>
        <NowPlayingPlayer model={props.shell.nowPlaying} />
      </Show>
      <SidebarStatus shell={props.shell} />
    </>
  )
  return (
    <div ref={attach(frame)} {...sx(styles.frame, bar() && roomForBar)}>
      <Show when={bar()}>
        <NowPlayingPlayer model={props.shell.nowPlaying} bar />
      </Show>
      <Contained
        fallback={
          <>
            <TitleStrip leading={back()} />
            <Problem text="Settings can't be shown." action="Reload" onAction={() => props.services.reload()} />
          </>
        }
      >
        <ChunkPane
          title="Settings"
          ownStrip
          leading={back()}
          trailing={null}
          services={props.services}
          chunk={props.services.views.settings}
          failedText="Settings couldn't load."
        >
          {(chunk) => <chunk.SettingsBody services={props.services} shell={props.shell} status={status()} />}
        </ChunkPane>
      </Contained>
    </div>
  )
}

const styles = stylex.create({
  frame: { position: "relative", display: "flex", flexDirection: "column", blockSize: "100%", backgroundColor: color.windowBackground, outline: "none" },
})
