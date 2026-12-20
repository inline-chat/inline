/**
 * The photos on screen now, and the URL each is drawn from: a photo's media
 * box lists it here once the image has decoded and takes it back when the
 * image leaves the page, so a listed URL is always loaded and alive. The
 * media viewer draws it until the photo's large size has arrived.
 */

import type { PhotoID } from "@inline/ids"

type Shown = { readonly url: string; readonly width: number }

const shown = new Map<PhotoID, Set<Shown>>()

/** List a photo drawn `width` CSS pixels wide. Returns the function that takes it back. */
export const listShownPhoto = (id: PhotoID, url: string, width: number): (() => void) => {
  const entry: Shown = { url, width }
  const entries = shown.get(id) ?? new Set()
  entries.add(entry)
  shown.set(id, entries)
  return () => {
    entries.delete(entry)
    if (entries.size === 0 && shown.get(id) === entries) shown.delete(id)
  }
}

/** The URL of this photo as the page shows it now (the largest, when it is there more than once). */
export const shownPhotoUrl = (id: PhotoID | undefined): string | undefined => {
  let best: Shown | undefined
  for (const entry of (id !== undefined && shown.get(id)) || []) if (!best || entry.width > best.width) best = entry
  return best?.url
}
