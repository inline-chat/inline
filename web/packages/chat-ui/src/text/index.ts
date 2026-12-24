export { buildTextDocument, marksWith, noMarks, type TextRenderOptions } from "./build"
export { changedBlockKeys, reuseUnchanged, updateTextDocument } from "./reuse"
export { applyHighlights, highlightTextDocument, MAX_HIGHLIGHT_RANGES, normalizeHighlightRanges } from "./highlight"
export { copyText, documentPreview, documentText, type CopyOptions } from "./document-text"
export { defaultPreviewLength, previewText, type PreviewOptions } from "./plain"
export {
  ellipsis,
  firstGrapheme,
  graphemeEndAtOrAfter,
  graphemeStartAtOrBefore,
  splitsSurrogatePair,
  truncateGraphemes,
} from "./graphemes"
export * from "./types"
