export type ScenarioSpec = {
  id: string
  kind: "sendDm" | "sendThread" | "getChats" | "history" | "replay" | "userReplay" | "checkpoint" | "enqueue" | "chatOpen" | "dialog" | "read"
  size: number
  variant?: "closed" | "retry" | "reply" | "empty" | "noop" | "revoked"
  maxCommands: number
}

// These are reviewed upper bounds for complete operations, including tracked
// detached work and transaction control. They describe current costs, not targets.
// Fixture or semantic changes require a version bump before comparing timings.
export const scenarioVersion = 4

// Coherent reads submit BEGIN, SET TRANSACTION and COMMIT. Catalog discovery
// additionally prepares missing dialogs, reads candidate IDs, checks their
// access, and then hydrates only the authorized chats (one statement more than
// hydrating every candidate before the check). History reads its explicit chat
// once inside the snapshot. Fixed costs do not scale with rows.
const snapshotCommands = 3
const catalogAdmissionCommands = 3
// One indexed lookup for per-dialog counts or per-page unread activity flags.
const unreadActivityCommands = 1
// One indexed lookup for the Acks of a page's messages, whatever its size.
// A page with Acks also loads their people.
const messageAckCommands = 1
// DM writes check whether the sender is a bot before retry recovery, enforcing
// the same bot contact policy on retries as on first sends.
const dmSenderIdentityCommands = 1
// Reopening a DM sends its peer (with photo, one query) on the chat open, so a recipient who
// never saw the sender can name the chat before any history arrives.
const dmOpenPeerCommands = 1
// A list of chats says which bots take each thread's messages, read in one batch.
const followingBotsCommands = 1
export const scenarios: readonly ScenarioSpec[] = [
  { id: "send.dm.open", kind: "sendDm", size: 1, maxCommands: 21 },
  { id: "send.dm.closed", kind: "sendDm", size: 1, variant: "closed", maxCommands: 42 + dmOpenPeerCommands },
  { id: "send.dm.retry", kind: "sendDm", size: 1, variant: "retry", maxCommands: 7 + dmSenderIdentityCommands },
  ...[1, 10, 100].map((size): ScenarioSpec => ({ id: `send.public.${size}`, kind: "sendThread", size, maxCommands: 28 })),
  // The parent card refresh reads every recipient's thread projection in one batch.
  ...[1, 10, 100].map((size): ScenarioSpec => ({ id: `send.reply.${size}`, kind: "sendThread", size, variant: "reply", maxCommands: 54 })),
  ...[1, 10, 100].map((size): ScenarioSpec => ({ id: `getChats.${size}`, kind: "getChats", size, maxCommands: 11 + snapshotCommands + catalogAdmissionCommands + unreadActivityCommands })),
  { id: "history.50", kind: "history", size: 50, maxCommands: 7 + snapshotCommands + unreadActivityCommands + messageAckCommands },
  { id: "updates.replay.empty", kind: "replay", size: 0, variant: "empty", maxCommands: 7 },
  { id: "updates.replay.message", kind: "replay", size: 1, maxCommands: 23 },
  // New IDs preserve the existing fixture version and prior scenario meanings.
  { id: "updates.user-replay.100", kind: "userReplay", size: 100, maxCommands: 17 + followingBotsCommands },
  { id: "updates.user-replay.revoked.100", kind: "userReplay", size: 100, variant: "revoked", maxCommands: 17 + followingBotsCommands },
  { id: "updates.checkpoint", kind: "checkpoint", size: 1, maxCommands: 6 },
  // Fence, ordered owner lock, range allocation and one journal insert for any owner count.
  ...[1, 10, 100].map((size): ScenarioSpec => ({ id: `updates.enqueue.${size}`, kind: "enqueue", size, maxCommands: 7 })),
  // One ordered owner lock, one unread count and one journal batch for all members.
  ...[1, 50, 500].map((size): ScenarioSpec => ({ id: `chatList.open.${size}`, kind: "chatOpen", size, maxCommands: 14 + followingBotsCommands })),
  ...[1, 10, 100].map((size): ScenarioSpec => ({ id: `dialogs.noop.${size}`, kind: "dialog", size, maxCommands: 5 })),
  { id: "read.advance", kind: "read", size: 1, maxCommands: 12 },
  { id: "read.noop", kind: "read", size: 1, variant: "noop", maxCommands: 5 },
]

export const defaultScenarios = ["send.dm.open", "send.public.100", "getChats.100", "updates.replay.empty", "updates.enqueue.100"]

export function selectScenarios(ids: readonly string[]): ScenarioSpec[] {
  const unique = [...new Set(ids)]
  if (!unique.length) throw new Error("Select at least one benchmark scenario")
  return unique.map((id) => {
    const scenario = scenarios.find((entry) => entry.id === id)
    if (!scenario) throw new Error(`Unknown backend scenario: ${id}. Use --list.`)
    return scenario
  })
}
