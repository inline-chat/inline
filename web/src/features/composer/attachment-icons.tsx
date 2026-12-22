/** Icons of the attachment strip, apart from the composer's own: they load with the strip. */

/** A file in the attachment strip. */
export function FileIcon(props: { size?: number }) {
  const size = () => props.size ?? 16
  return (
    <svg width={size()} height={size()} viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width={1.5} stroke-linejoin="round" aria-hidden="true">
      <path d="M4 1.75h5.25L12.5 5v9.25h-8.5z" />
      <path d="M9 1.75V5.25h3.5" />
    </svg>
  )
}

/** Try again. */
export function RetryIcon(props: { size?: number }) {
  const size = () => props.size ?? 14
  return (
    <svg width={size()} height={size()} viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width={1.75} stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <path d="M13 8a5 5 0 1 1-1.5-3.55" />
      <path d="M13 2.75v2.5h-2.5" />
    </svg>
  )
}
