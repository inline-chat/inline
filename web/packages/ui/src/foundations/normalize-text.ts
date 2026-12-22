/** Text as search and typeahead compare it: no accents, no outer spaces, lower case. */
export const normalizeText = (text: string): string =>
  text
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .trim()
    .toLocaleLowerCase()
