/**
 * The account pane for a destination: New Thread, Create a Space, an
 * invitation, a space or a profile. In the account panes' chunk
 * (`account-panes-chunk.ts`), with the panes it chooses between; `PaneArea`
 * draws the frame around it.
 */

import type { Destination, PaneId } from "@inline/view"
import * as stylex from "@stylexjs/stylex"
import { Match, Switch } from "solid-js"
import { CreateSpacePane, InvitePane, JoinPublicSpacePane, PageForms, SpacePane, UserPane } from "../features/account-panes"
import { NewThreadPane } from "../features/new-thread/NewThreadPane"
import { InlineMark } from "./icons"
import { destinationOf } from "./pane-registry"
import type { AppServices } from "./services"
import type { ShellModel } from "./shell-model"

export function AccountPaneBody(props: { services: AppServices; shell: ShellModel; paneId: PaneId; destination: Destination }) {
  const session = () => props.shell.session
  const forms = () => props.shell.pageForms((keeping) => new PageForms(session(), keeping))
  const copyText = (text: string) => {
    void Promise.resolve(props.services.copyText(text)).then((copied) => {
      if (copied !== false) props.shell.toasts.show({ title: "Copied" })
    })
  }
  const focusChat = () => props.shell.focusComposerWhenReady()
  return (
    <Switch>
      <Match when={destinationOf(props.destination, "newThread")}>
        {(destination) => (
          <NewThreadPane
            thread={forms().newThread}
            spaceId={destination().spaceId}
            options={{
              safeUrl: props.services.safeUrl,
              sendKey: props.services.preferences.sendKey,
              suggest: (trigger) => (trigger.kind === "emoji" ? props.shell.emoji.suggest(trigger) : []),
            }}
            spellcheck={props.services.preferences.spellCheck.get()}
            centered={props.services.appearance.centeredChats}
            register={(composer) => props.shell.registerComposer(props.paneId, composer)}
            onMade={(chatId) => {
              session().workspace.replace({ kind: "chat", chatId })
              focusChat()
            }}
          >
            <span {...stylex.attrs(styles.mark)}>
              <InlineMark />
            </span>
          </NewThreadPane>
        )}
      </Match>
      <Match when={destinationOf(props.destination, "createSpace")}>
        <CreateSpacePane session={session()} form={forms().createSpace} />
      </Match>
      <Match when={destinationOf(props.destination, "invite")}>
        {(destination) => <InvitePane session={session()} token={destination().token} />}
      </Match>
      <Match when={destinationOf(props.destination, "joinSpace")}>
        {(destination) => <JoinPublicSpacePane session={session()} handle={destination().handle} />}
      </Match>
      <Match when={destinationOf(props.destination, "space")}>
        {(destination) => <SpacePane session={session()} spaceId={destination().spaceId} copyText={copyText} />}
      </Match>
      <Match when={destinationOf(props.destination, "user")}>
        {(destination) => <UserPane session={session()} userId={destination().userId} onChatOpened={focusChat} />}
      </Match>
    </Switch>
  )
}

const styles = stylex.create({
  mark: { opacity: 0.07 },
})
