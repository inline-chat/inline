/**
 * The last pattern is the flags of England, Scotland and Wales: a black flag, invisible letters (gbeng, gbsct, gbwls)
 * and an end mark. Only those three, since any other letters would be hidden text.
 */
export const isSingleEmoji = (value: string): boolean =>
  /^(?:\p{Extended_Pictographic}(?:\p{Emoji_Modifier})?(?:\uFE0F|\uFE0E)?(?:\u200D\p{Extended_Pictographic}(?:\p{Emoji_Modifier})?(?:\uFE0F|\uFE0E)?)*|\p{Regional_Indicator}{2}|[#*0-9]\uFE0F?\u20E3|\u{1F3F4}\u{E0067}\u{E0062}(?:\u{E0065}\u{E006E}\u{E0067}|\u{E0073}\u{E0063}\u{E0074}|\u{E0077}\u{E006C}\u{E0073})\u{E007F})$/u.test(
    value,
  )
