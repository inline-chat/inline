/**
 * The menu kit for menus whose entries are in the content chunk
 * (`chat-menus.tsx`). Both load after the first paint, the content first; a
 * menu asked for before they are here opens when they are.
 */

import { menuKit, type MenuKitSource } from "@inline/ui"
import type { Loadable } from "../../app/views"
import type { ContentChunk } from "./content-chunk"

export const menuKitWith = (content: Pick<Loadable<ContentChunk>, "value" | "load">): MenuKitSource => ({
  peek: () => (content.value.peek() ? menuKit.peek() : undefined),
  load: async () => {
    const [kit, chunk] = await Promise.all([menuKit.load(), content.load()])
    if (!chunk) throw new Error("content chunk not loaded")
    return kit
  },
})
