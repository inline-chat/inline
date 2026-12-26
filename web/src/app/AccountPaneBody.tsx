/**
 * The account pane for a destination: New Thread, Create a Space, an
 * invitation, a space or a profile. In the account panes' chunk
 * (`account-panes-chunk.ts`), with the panes it chooses between; `PaneArea`
 * draws the frame around it.
 */

import type { Destination } from "@inline/view"
import { Match, Switch } from "solid-js"
import { CreateSpacePane, InvitePane, JoinPublicSpacePane, NewThreadPane, PageForms, SpacePane, UserPane } from "../features/account-panes"
import { destinationOf } from "./pane-registry"
import type { AppServices } from "./services"
import type { ShellModel } from "./shell-model"

export function AccountPaneBody(props: { services: AppServices; shell: ShellModel; destination: Destination }) {
  const session = () => props.shell.session
  const forms = () => props.shell.pageForms(() => new PageForms(session()))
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
            session={session()}
            form={forms().newThread}
            spaceId={destination().spaceId}
            onChatOpened={focusChat}
          />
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
