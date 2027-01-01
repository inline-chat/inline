// Decimal digits a keyboard may type in place of 0-9: Arabic-Indic, Persian and Urdu, Devanagari,
// Bengali, and full-width. The web app maps the same ones (web/src/features/signin/format.ts).
const DIGIT_ZEROS = [0x0660, 0x06f0, 0x0966, 0x09e6, 0xff10]

/** A sign-in code as it was sent, when it was typed with another script's digits. */
export const withAsciiDigits = (code: string): string =>
  code.replace(/\p{Nd}/gu, (digit) => {
    const value = digit.codePointAt(0)!
    const zero = DIGIT_ZEROS.find((candidate) => value >= candidate && value <= candidate + 9)
    return zero === undefined ? digit : String(value - zero)
  })
