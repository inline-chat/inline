import { HANDSHAKE_SUITE_1 } from "@inline-chat/protocol/server"

// The state of each handshake suite on this server (packages/protocol/docs/handshake-v2.md,
// section 9.5). These are build constants: a suite changes state by a deploy, never at runtime.

/** Suites new handshakes are accepted for, as a bit per suite. Sent to clients as `accepted_suites`. */
export const HANDSHAKE_V2_ACCEPTED_SUITES = 1 << HANDSHAKE_SUITE_1

/**
 * Suites broken badly enough that holding one of their keys proves nothing. Their keys are
 * refused and are never the source of a key move: the device logs in again.
 */
export const HANDSHAKE_DISTRUSTED_SUITES = 0
