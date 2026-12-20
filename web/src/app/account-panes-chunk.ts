/**
 * The account panes' chunk: New Thread, Create a Space, an invitation, a
 * space's invitations and a person's profile (`features/account-panes`),
 * loaded when a pane opens one of them, or after the shell's first paint.
 */

export { CreateSpacePane, InvitePane, JoinPublicSpacePane, NewThreadPane, PageForms, ProfileEditor, SpacePane, UserPane } from "../features/account-panes"

export type AccountPanesChunk = typeof import("./account-panes-chunk")
