import { expect, test } from "bun:test"
import { withAsciiDigits } from "./loginCodeDigits"

test("reads a code typed with another script's digits, and changes nothing else", () => {
  for (const typed of ["۱۲۳۴۵۰", "١٢٣٤٥٠", "१२३४५०", "১২৩৪৫০", "１２３４５０", "123450", "١٢٣450"]) {
    expect(withAsciiDigits(typed)).toBe("123450")
  }
  // A script the web app doesn't map either, and text that is no code.
  expect(withAsciiDigits("๑๒๓ ab-1½")).toBe("๑๒๓ ab-1½")
})
