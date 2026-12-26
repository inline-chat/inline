/** The type a folder has among the files of `transferFiles`. */
export const FOLDER_TYPE = "inode/directory"

/**
 * The files of a drop or a paste. Browsers hand over a folder as a file that
 * cannot be read, and say what it is only here, during the event: it comes out
 * as an empty file of `FOLDER_TYPE`, for the attachments to refuse in words.
 */
export const transferFiles = (data: DataTransfer): File[] => {
  // The files in `items`, in the order of `files`.
  const items = Array.from(data.items ?? []).filter((item) => item.kind === "file")
  return Array.from(data.files ?? [], (file, index) =>
    items[index]?.webkitGetAsEntry?.()?.isDirectory ? new File([], file.name, { type: FOLDER_TYPE }) : file,
  )
}
