/**
 * Message content views: media, rich blocks, attachments, bot buttons,
 * service rows and the lines around a message. Views render the render
 * models from `@inline/chat-ui`; the framework-free controllers here own
 * loading, playback, forms and timers.
 */

export {
  ActionRunner,
  buttonDisclosure,
  COPY_PREVIEW_GRAPHEMES,
  disclosureText,
  type ButtonDisclosure,
  type ButtonPresentation,
  type GrantCheck,
  presentButton,
} from "./buttons"
export { type ContentModels, ContentMemo, DisclosureState, hasContent } from "./content-memo"
export {
  type ContentEnv,
  type ContentEnvInput,
  type ContentHandlers,
  type ContentLayout,
  type ContentNames,
  createContentEnv,
  type DownloadProgress,
  type OpenMediaInput,
  type PersonPresentation,
  type RowDownloads,
} from "./env"
export { displayFileName, downloadFileName, splitFileName, UNNAMED_FILE, type FileNameParts } from "./file-name"
export { FormAnswers, type FormGone } from "./form-answers"
export { FormController, formLockReason, type FormSubmit } from "./form-controller"
export { type Condition, GifPlaybackController, type GifPlaybackOptions } from "./gif-playback"
export { browserObjectUrls, type ObjectUrlApi, PreviewUrls, type PreviewUrlsOptions } from "./preview-urls"
export { LoadedMedia, RevealController, type RevealOptions, type RevealStatus } from "./reveal"
export { type ContentTone, RowContent } from "./row-content"
export {
  cdnMediaSources,
  type CdnMediaSourcesOptions,
  constantSource,
  type ElementPart,
  type MediaOwner,
  type MediaSource,
  type MediaSources,
  type MediaSourceState,
  mediaUrl,
  type UploadSource,
  type UploadSourceState,
} from "./sources"
export { ElapsedTimer, TransientFlag } from "./timers"
export { type VoiceNote, VoicePlayback, type VoicePlaybackOptions, type VoiceStatus } from "./voice-playback"

export { ExternalTaskCard, Attachments, UrlPreviewCard } from "./AttachmentViews"
export { BlockView, RichBlocks, StatusBadge } from "./BlockViews"
export { ButtonRows, CardButtons } from "./ButtonViews"
export { FormView } from "./FormView"
export { Album, BlockImage, DocumentRow, PhotoBox, VisualMedia } from "./MediaViews"
export { MessageThumbnail } from "./MessageThumbnail"
export { VoiceRow } from "./VoiceRow"
export { AlbumFiles, AlbumGrid } from "./AlbumGrid"
export {
  allSections,
  type ContentSection,
  MessageContent,
  MessageMedia,
  type MessageContentProps,
} from "./MessageContent"
export { RichTextView } from "./RichText"
export { downloadFraction, downloadSizeText, MINIMUM_RING_FRACTION, showsUpload, uploadFraction } from "./transfer"
export { DownloadButton, DownloadOverlay, UploadOverlay } from "./TransferViews"
export { ForwardLine, RepliesSummary, ServiceRow, type ServiceRowProps } from "./ServiceViews"
