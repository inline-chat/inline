/** Whether an event target takes typed characters itself (type anywhere to focus). Tested with a stand-in document. */

/** Inputs, text areas, selects and anything editable take typed characters themselves. */
export const isEditableTarget = (target: EventTarget | null): boolean => {
  if (!target || typeof (target as Element).closest !== "function") return false
  const element = target as HTMLElement
  if (element.isContentEditable) return true
  const tag = element.localName
  if (tag === "textarea" || tag === "select") return true
  if (tag === "input") {
    const type = (element as HTMLInputElement).type
    return !["button", "checkbox", "radio", "range", "color", "file", "image", "reset", "submit"].includes(type)
  }
  // Dialogs and menus own their keys.
  return element.closest("dialog, [role=menu], [role=listbox], [role=dialog], [role=combobox]") !== null
}
