/** Whether a point is on words that can be selected: a double click there selects one. */
export const isOnWords = (doc: Document, x: number, y: number): boolean => {
  const position = doc.caretPositionFromPoint?.(x, y)
  const older = position ? undefined : (doc as { caretRangeFromPoint?: (x: number, y: number) => Range | null }).caretRangeFromPoint?.(x, y)
  const node = position?.offsetNode ?? older?.startContainer
  const offset = position?.offset ?? older?.startOffset ?? 0
  if (!node || node.nodeType !== Node.TEXT_NODE || !node.parentElement) return false
  if (doc.defaultView?.getComputedStyle(node.parentElement).userSelect === "none") return false
  // The nearest place for a caret can be far from the point: the letters on both sides of it must be under it.
  const range = doc.createRange()
  range.setStart(node, Math.max(0, offset - 1))
  range.setEnd(node, Math.min((node as Text).length, offset + 1))
  return [...range.getClientRects()].some((rect) => x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom)
}
