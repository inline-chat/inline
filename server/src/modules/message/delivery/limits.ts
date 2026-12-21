/**
 * How long one part of a delivery may hold up the next, in milliseconds. Each takes a few milliseconds
 * unless it waits for a busy database row; past the limit it finishes on its own.
 */
export const deliveryLimits = {
  /**
   * The message waits this long for its thread to be followed: longer than one lock timeout. A bot looks
   * up whether it follows the thread when the message arrives, and stays silent if it doesn't yet.
   */
  followBeforeMessage: 6_000,
  /** Recipients' pushes wait this long for the chat to open on their side first. */
  dialogsBeforeMessage: 500,
  /** The sender waits this long for a reply thread's card in the parent chat. */
  parentCardBeforeReturn: 500,
}
