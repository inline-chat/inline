/**
 * The update affordance in the sidebar's title strip. A chunk of its own:
 * it shows only once a new build is waiting, long after the first paint
 * (`SidebarColumn.tsx` loads it then).
 */

import { Button, IconButton } from "@inline/ui/solid"
import * as stylex from "@stylexjs/stylex"
import { UpdateIcon } from "./icons"
import type { AppServices } from "./services"

/** Words of the update affordance. */
export const updateText = { label: "Update ready: Reload", tooltip: "A new version of Inline is ready. Reload to use it." } as const

/**
 * "Update ready: Reload", for when the platform has a new build waiting
 * (the caller shows it then); never reloads by itself. The strip's title keeps priority: in a
 * strip narrower than 320 px (the default sidebar is 240 px) it is an icon
 * button with the words as its name and tooltip (`TitleStrip` is a size
 * container).
 */
export function UpdateButton(props: { services: AppServices }) {
  const apply = () => props.services.applyUpdate()
  return (
    <>
      <Button size="small" variant="plain" icon={<UpdateIcon />} title={updateText.tooltip} onClick={apply} style={styles.updateWide}>
        {updateText.label}
      </Button>
      <IconButton size="small" label={updateText.label} icon={<UpdateIcon />} onClick={apply} style={styles.updateNarrow} />
    </>
  )
}

/** Narrower strips show the update control as an icon (the title would otherwise shrink to a letter). */
const NARROW_STRIP = "@container (max-width: 319px)"

const styles = stylex.create({
  updateWide: {
    display: { default: "inline-flex", [NARROW_STRIP]: "none" },
  },
  updateNarrow: {
    display: { default: "none", [NARROW_STRIP]: "inline-flex" },
  },
})
