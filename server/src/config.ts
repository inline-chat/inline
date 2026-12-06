import { EMAIL_PROVIDER, isProd } from "@in/server/env"

export const IS_PROD = isProd
export { EMAIL_PROVIDER }

export const MAX_FILE_SIZE = 500 * 1024 * 1024 // 500 MB
export const USE_PHOTO_PROXY = IS_PROD

export const FILES_PATH_PREFIX = "files" // so stored in "files/.../....png"
