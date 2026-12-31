import { signal, type ReadSignal } from "@inline/reactive"

const coarse = typeof matchMedia === "function" ? matchMedia("(pointer: coarse)") : undefined
const touched = signal(coarse?.matches ?? false)
coarse?.addEventListener("change", (event) => touched.set(event.matches))

/** Whether the main pointer is a finger, as `@media (pointer: coarse)` has it. */
export const touchFirst: ReadSignal<boolean> = touched
