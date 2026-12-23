import type { IMessageType } from "@protobuf-ts/runtime"
import { customType } from "drizzle-orm/pg-core"
import {
  contentEncryptionWritesEnabled, openContent, openContentText, sealContent, sealContentText,
} from "../../modules/encryption/contentEncryption"
import { Log } from "../../utils/log"

const log = new Log("db.encrypted")

/** Drizzle applies these codecs to inserts, updates, projections and relational reads. */
export const encryptedText = (name: string, purpose: string, maxCharacters?: number) => customType<{ data: string; driverData: string }>({
  dataType: () => "text",
  toDriver: (value) => {
    if (maxCharacters !== undefined && Array.from(value).length > maxCharacters) {
      throw new Error("Content exceeds storage character limit")
    }
    return contentEncryptionWritesEnabled() ? sealContentText(value, purpose) : value
  },
  fromDriver: (value) => openContentText(value, purpose),
})(name)

/** A list of strings in one value, which doesn't show how many there are. */
export const encryptedStrings = (name: string, purpose: string) => customType<{ data: string[]; driverData: string }>({
  dataType: () => "text",
  toDriver: (value) => {
    const list = JSON.stringify(value)
    return contentEncryptionWritesEnabled() ? sealContentText(list, purpose) : list
  },
  fromDriver: (value) => JSON.parse(openContentText(value, purpose)) as string[],
})(name)

export const encryptedBytes = (name: string, purpose: string) => customType<{ data: Buffer; driverData: Buffer | string }>({
  dataType: () => "bytea",
  toDriver: (value) => contentEncryptionWritesEnabled() ? sealContent(value, purpose) : value,
  fromDriver: (value) => openContent(
    typeof value === "string" ? Buffer.from(value.replace(/^\\x/, ""), "hex") : value,
    purpose,
  ),
})(name)

/** Text that is always encrypted: for columns no server without a reader has written. */
export const alwaysEncryptedText = (name: string, purpose: string) => customType<{ data: string; driverData: string }>({
  dataType: () => "text",
  toDriver: (value) => sealContentText(value, purpose),
  fromDriver: (value) => openContentText(value, purpose),
})(name)

/**
 * A protocol message, always encrypted: for columns no server without a reader has written.
 * A row that can't be read is null, so it doesn't fail the page it is on.
 */
export const encryptedProto = <T extends object>(name: string, purpose: string, type: IMessageType<T>) =>
  customType<{ data: T | null; driverData: Buffer | string | null }>({
    dataType: () => "bytea",
    toDriver: (value) => value && sealContent(type.toBinary(value), purpose),
    fromDriver: (value) => {
      if (value === null) return null
      try {
        return type.fromBinary(openContent(
          typeof value === "string" ? Buffer.from(value.replace(/^\\x/, ""), "hex") : value,
          purpose,
        ))
      } catch (error) {
        log.error("a stored message can't be read", { purpose, error })
        return null
      }
    },
  })(name)
