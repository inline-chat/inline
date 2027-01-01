import * as stylex from "@stylexjs/stylex"

/**
 * The measures of the minimal message style, at 13px text (Mac
 * `MessageSizeCalculator.calculateMinimalSizeInternal` and
 * `MinimalMessageView`). Those that code reckons with are there too:
 * `widest` in `ChatPane.tsx`, `islandGap` in chat-ui's `media/mosaic.ts`, and
 * the buttons' height in its `attachments/buttons.ts`.
 */
export const minimal = stylex.defineConsts({
  // Across
  /** Before the avatar, and after everything. */
  side: "17px",
  avatarGap: "8px",
  /** The text's widest, unless the list is a centered column (`--message-widest` in `TimelineView`). */
  widest: "var(--message-widest, 600px)",
  /** The text's room in this pane, without the centered column. */
  room: "calc(100cqi - 90px)",
  /** What your own message leaves free at the end, for the sign of its sending. */
  signRoom: "18px",
  /** From the hover box to the row's sides, and its corners. */
  hoverSide: "11px",
  hoverRadius: "10px",
  /** From the row's end to the quick actions: 8px inside the hover box. */
  actionsEnd: "19px",

  // Down: around the row
  rowAbove: "1px",
  rowBelow: "1px",
  /** Above the first message of a run, and above one under a day row. */
  runGap: "8px",
  dayGap: "2px",
  /** The quick actions stand on the hover box's top edge: their top, from the row's, for the same two and for a later message. */
  actionsRun: "-9px",
  actionsDay: "-15px",
  actionsFollowUp: "-23px",

  // Down: the line of the name
  /** 15px of the desktop's 13px letters, 19 of a phone's 16: they are clipped at its edge. */
  nameHeight: "round(19em / 16, 1px)",
  nameBelow: "2px",
  /** The Mac's letters stand this much lower in that height. */
  nameLower: "1px",
  nameTimeGap: "6px",
  /** The avatar's top, from the name's. */
  avatarBelowName: "2px",
  /** "Failed" on a later message, before its first line: from the text, and from its top. */
  failedGap: "6px",
  failedTop: "1px",

  // Down: words with at most reactions and buttons. One line has this much more room, shared out above and below it; two lines fill it.
  wordsAbove: "3",
  wordsBelow: "4",
  overButtonsBelow: "3",
  overReactionsBelow: "1",
  /** One line over one line of reactions has more under those: together they are this much taller than the line. */
  reactedRoom: "45px",

  // Down: parts. Above and below each, and what the first of them adds at the row's end.
  forwardGap: "2px",
  replyGap: "4px",
  replyHeight: "40px",
  /** A reply's line is this wide at least, where there is room. */
  replyWidth: "260px",
  pictureGap: "4px",
  fileGap: "8px",
  pictureOverWords: "10px",
  /** Under words with other parts, and under those with reactions, link previews or tasks after them. */
  wordsAfterParts: "1px",
  wordsBeforeParts: "3px",
  previewAbove: "5px",
  previewBelow: "2px",
  taskAbove: "10px",
  taskBelow: "4px",
  summaryGap: "4px",
  buttonsAbove: "4px",

  // Content
  pictureRadius: "11px",
  /** An album's pictures, each alone. */
  islandGap: "6px",
  islandRadius: "8px",
  previewsWidest: "350px",
  fileWidest: "420px",

  // Reactions. A chip has 1px of its own under it.
  reactionsAbove: "3px",
  reactionsBelow: "9px",
  /** From the row's end to the last line of chips, for the Ack beside it. */
  reactionsEnd: "10px",

  // The Ack, and "Sent via"
  ackGap: "8px",
  ackLineAbove: "3px",
  /** The widest Ack (three faces), and the gap before it: what chips leave free beside it. */
  ackRoom: "54px",
  footer: "20px",
  footerLine: "16px",
})
