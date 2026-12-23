/**
 * Links in text that carries no entity for them, found when the message is
 * drawn, as the Mac app does (`InlineUI/TextProcessing/LinkDetector.swift`).
 * Bots, the CLI and the SDK often send plain text; without this their URLs
 * could not be clicked on the web.
 *
 * Two passes: anything with an explicit scheme (`https://...`), then bare
 * domains on a known ending (`inline.chat/docs`). Whether a match may become
 * a link is `safeLink`'s decision, not this module's: schemes it refuses
 * (`ftp:`, `file:`, ...) stay text. Pure; ranges are UTF-16 code units.
 */

export type DetectedLink = { readonly start: number; readonly end: number }

/** Endings a bare domain is linked on: the Mac's list less the ones it excludes (`excludedBareDomainTLDs`). */
const endings =
  "com net org edu gov mil int app blog biz cloud club dev digital live news online page site shop store tech top xyz chat cat " +
  "ac ad ae af ag ai al am ao ar at au aw az ba bb bd be bf bg bh bi bj bm bn bo br bs bt bw by bz " +
  "ca cd cf cg ch ci ck cl cm cn co cr cu cv cw cx cy cz de dj dk dm do dz ec ee eg er es et eu fi fj fk fm fo fr " +
  "ga gb gd ge gf gg gh gi gl gm gn gp gq gr gs gt gu gw gy hk hm hn hr ht hu ie il im in io iq ir is it je jm jo jp " +
  "ke kg kh ki km kn kp kr kw ky kz la lb lc li lk lr ls lt lu lv ly ma mc me mg mh mk mn mo mp mq mr ms mt mu mv mw mx my mz " +
  "na nc ne nf ng ni nl no np nr nu nz om pa pe pf pg ph pk pn pr pt pw qa re ro ru rw " +
  "sa sb sc sd se sg si sk sl sm sn so sr ss st su sv sx sy sz tc td tg th tj tk tl tm tn to tr tt tv tw tz " +
  "ua ug uk us uy uz va vc ve vg vi vn vu wf ws ye yt za zm zw"

/** A word character in any script (`\w` in the Mac's ICU pattern; JavaScript's is ASCII only). */
const word = "\\p{L}\\p{M}\\p{N}_"

/** Anchored once per scheme-shaped token, so a long token that fails is not retried at every character. */
const explicitScheme = /(?<![A-Za-z0-9+.-])[0-9+.-]*([A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s<>[\]{}"']+)/g

const bareDomain = new RegExp(
  `(?<![${word}.\\-])(?=[${word}])[${word}\\-]+(?:\\.[${word}\\-]+)*\\.(?:${endings.split(" ").join("|")})(?![${word}])(?:/[^\\s<>()\\[\\]{}"']*)?`,
  "giu",
)

/** What may stand right before a bare domain: nothing, a space, or an opening bracket or quote. */
const opensDomain = /[\s([{"']/

const sentenceEnd = /[,.!?:;'"]/

/**
 * Where a link found as `value` ends: before the punctuation that ends the
 * sentence, and before a closing parenthesis it did not open (the one bracket
 * a match can hold). One pass, however long the run is.
 */
const linkLength = (value: string): number => {
  let end = value.length
  while (end > 0 && sentenceEnd.test(value.charAt(end - 1))) end -= 1
  if (value.charAt(end - 1) !== ")") return end
  let unopened = 0
  for (let i = 0; i < end; i += 1) {
    const character = value.charAt(i)
    if (character === ")") unopened += 1
    else if (character === "(") unopened -= 1
  }
  for (; unopened > 0 && value.charAt(end - 1) === ")"; unopened -= 1) end -= 1
  return end
}

/** The ranges of `text` that read as links, in order, never overlapping. */
export const detectLinks = (text: string): readonly DetectedLink[] => {
  const explicit: DetectedLink[] = []
  if (text.includes("://")) {
    for (const match of text.matchAll(explicitScheme)) {
      const value = match[1] ?? ""
      const start = match.index + match[0].length - value.length
      const end = start + linkLength(value)
      if (end > start) explicit.push({ start, end })
    }
  }
  // Prose with only sentence-ending dots skips the scan.
  if (!/\.[^\s\d.]/.test(text)) return explicit
  const found: DetectedLink[] = []
  let next = 0
  for (const match of text.matchAll(bareDomain)) {
    const start = match.index
    if (start > 0 && !opensDomain.test(text.charAt(start - 1))) continue
    const end = start + linkLength(match[0])
    // Both lists are in order: what ends before this one starts is behind.
    while (next < explicit.length && explicit[next]!.end <= start) found.push(explicit[next++]!)
    if (next < explicit.length && explicit[next]!.start < end) continue
    found.push({ start, end })
  }
  return found.length === 0 ? explicit : found.concat(explicit.slice(next))
}
