/**
 * The appearance commands, shaped like `@inline/view`'s `CommandSpec` so the
 * registry can register them as they are (this package does not depend on
 * `view`). Titles are the Mac app's View menu (AppMenu.swift,
 * `setupTextSizeMenuItems`). Its keys, Cmd+0, Cmd+= and Cmd+-, are the
 * browser's zoom here.
 */

import { computed, type ReadSignal } from "@inline/reactive"
import type { AppearanceController } from "./controller"
import type { Appearance, MessageStyle } from "./settings"

export type AppearanceCommandSpec = {
  readonly id: string
  readonly title: string
  readonly category: "view"
  readonly enabled?: ReadSignal<boolean>
  readonly repeat?: boolean
  readonly run: () => void
}

export const APPEARANCE_COMMAND_IDS = {
  textSizeReset: "view.textSize.reset",
  textSizeIncrease: "view.textSize.increase",
  textSizeDecrease: "view.textSize.decrease",
  appearanceLight: "view.appearance.light",
  appearanceDark: "view.appearance.dark",
  appearanceSystem: "view.appearance.system",
  messageStyleBubble: "view.messageStyle.bubble",
  messageStyleMinimal: "view.messageStyle.minimal",
} as const

export function appearanceCommands(controller: AppearanceController): AppearanceCommandSpec[] {
  const appearance = (id: string, title: string, value: Appearance): AppearanceCommandSpec => ({
    id,
    title,
    category: "view",
    enabled: computed(() => controller.appearance.get() !== value),
    run: () => controller.setAppearance(value),
  })
  const messageStyle = (id: string, title: string, value: MessageStyle): AppearanceCommandSpec => ({
    id,
    title,
    category: "view",
    enabled: computed(() => controller.messageStyle.get() !== value),
    run: () => controller.setMessageStyle(value),
  })
  return [
    {
      id: APPEARANCE_COMMAND_IDS.textSizeReset,
      title: "Make Text Normal Size",
      category: "view",
      enabled: computed(() => !controller.isDefaultTextSize.get()),
      run: () => controller.resetTextSize(),
    },
    {
      id: APPEARANCE_COMMAND_IDS.textSizeIncrease,
      title: "Make Text Bigger",
      category: "view",
      enabled: controller.canIncreaseTextSize,
      repeat: true,
      run: () => {
        controller.increaseTextSize()
      },
    },
    {
      id: APPEARANCE_COMMAND_IDS.textSizeDecrease,
      title: "Make Text Smaller",
      category: "view",
      enabled: controller.canDecreaseTextSize,
      repeat: true,
      run: () => {
        controller.decreaseTextSize()
      },
    },
    appearance(APPEARANCE_COMMAND_IDS.appearanceLight, "Use Light Appearance", "light"),
    appearance(APPEARANCE_COMMAND_IDS.appearanceDark, "Use Dark Appearance", "dark"),
    appearance(APPEARANCE_COMMAND_IDS.appearanceSystem, "Use System Appearance", "system"),
    messageStyle(APPEARANCE_COMMAND_IDS.messageStyleBubble, "Use Bubble Message Style", "bubble"),
    messageStyle(APPEARANCE_COMMAND_IDS.messageStyleMinimal, "Use Minimal Message Style", "minimal"),
  ]
}
