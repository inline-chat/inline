/** Chat info's tabs where their words do not fit (Mac `PeerInfoTab.systemImage`). */

import type { JSX } from "@solidjs/web"
import type { ChatInfoPaneTab } from "./chat-info-model"

const icon = (paths: () => JSX.Element) => () => (
  <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round">
    {paths()}
  </svg>
)

export const tabIcons: Record<ChatInfoPaneTab, () => JSX.Element> = {
  participants: icon(() => (
    <>
      <circle cx="6" cy="5.4" r="2.3" />
      <path d="M1.8 12.8c.2-2.4 1.9-3.9 4.2-3.9s4 1.5 4.2 3.9M10.4 3.3a2.3 2.3 0 0 1 0 4.2M12 9.3c1.3.5 2.1 1.8 2.2 3.5" />
    </>
  )),
  threads: icon(() => (
    <path d="M9.6 9.6H5.4l-2.3 1.8V9.4A1.6 1.6 0 0 1 1.8 7.800V4.200a1.6 1.6 0 0 1 1.6-1.600h6.200a1.6 1.6 0 0 1 1.6 1.600v3.800a1.6 1.6 0 0 1-1.6 1.600ZM13 5.600a1.5 1.5 0 0 1 1.2 1.500v3.200a1.5 1.5 0 0 1-1 1.400v1.700l-2-1.600H8.2" />
  )),
  media: icon(() => (
    <>
      <rect x="1.8" y="3" width="12.4" height="10" rx="2" />
      <path d="m2.2 11.2 3.2-3.1 2.3 2.2 2.6-2.9 3.7 3.8" />
      <circle cx="6" cy="6" r=".6" />
    </>
  )),
  files: icon(() => <path d="M4.8 1.9h4l3.4 3.4v7.3a1.5 1.5 0 0 1-1.5 1.5H4.8a1.5 1.5 0 0 1-1.5-1.5V3.4a1.5 1.5 0 0 1 1.5-1.5ZM8.7 2.1v3.4h3.3" />),
  voice: icon(() => <path d="M2 7v2M4.4 5.2v5.6M6.8 2.8v10.4M9.2 5v6M11.6 6.2v3.6M14 7.2v1.6" />),
  links: icon(() => <path d="M6.7 9.3 9.3 6.7M7.3 4.7l1.2-1.2a2.83 2.83 0 0 1 4 4l-1.2 1.2M8.7 11.3l-1.2 1.2a2.83 2.83 0 0 1-4-4l1.2-1.2" />),
  edit: icon(() => <path d="M10.9 2.7a1.7 1.7 0 0 1 2.4 2.4l-7.5 7.5-3.2.8.8-3.2 7.5-7.5ZM9.5 4.1l2.4 2.4" />),
}
