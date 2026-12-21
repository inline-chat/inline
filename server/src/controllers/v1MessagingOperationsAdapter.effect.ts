import { Schema } from "effect"
import {
  AddReactionResult,
  CreatePrivateChatResult,
  CreateThreadResult,
  GetChatHistoryResult,
  GetDialogsResult,
  GetPrivateChatsResult,
  ReadMessagesResult,
  SendMessage20250509Result,
  SendMessageResult,
  UpdateDialogResult,
  type AddReactionInput,
  type CreatePrivateChatInput,
  type CreateThreadInput,
  type DeleteMessageInput,
  type GetChatHistoryInput,
  type GetDialogsInput,
  type GetPrivateChatsInput,
  type ReadMessagesInput,
  type SendComposeActionInput,
  type SendMessage20250509Input,
  type SendMessageInput,
  type UpdateDialogInput,
} from "./v1MessagingSchemas.effect"
import type {
  V1MessagingOperationsShape,
  V1MessagingProvidersContext,
} from "./v1MessagingOperations.effect"
import { invokeLegacyV1Operation } from "./v1MessagingProvidersOperationsAdapter.effect"

export interface LegacyV1MessagingOperations {
  readonly addReaction: (input: AddReactionInput, context: V1MessagingProvidersContext) => Promise<unknown>
  readonly createPrivateChat: (
    input: CreatePrivateChatInput,
    context: V1MessagingProvidersContext,
  ) => Promise<unknown>
  readonly createThread: (input: CreateThreadInput, context: V1MessagingProvidersContext) => Promise<unknown>
  readonly deleteMessage: (input: DeleteMessageInput, context: V1MessagingProvidersContext) => Promise<unknown>
  readonly getChatHistory: (input: GetChatHistoryInput, context: V1MessagingProvidersContext) => Promise<unknown>
  readonly getDialogs: (input: GetDialogsInput, context: V1MessagingProvidersContext) => Promise<unknown>
  readonly getPrivateChats: (input: GetPrivateChatsInput, context: V1MessagingProvidersContext) => Promise<unknown>
  readonly readMessages: (input: ReadMessagesInput, context: V1MessagingProvidersContext) => Promise<unknown>
  readonly sendComposeAction: (
    input: SendComposeActionInput,
    context: V1MessagingProvidersContext,
  ) => Promise<unknown>
  readonly sendMessage: (input: SendMessageInput, context: V1MessagingProvidersContext) => Promise<unknown>
  readonly sendMessage20250509: (
    input: SendMessage20250509Input,
    context: V1MessagingProvidersContext,
  ) => Promise<unknown>
  readonly updateDialog: (input: UpdateDialogInput, context: V1MessagingProvidersContext) => Promise<unknown>
}

export const makeV1MessagingOperations = (legacy: LegacyV1MessagingOperations): V1MessagingOperationsShape => ({
  addReaction: (input, context) =>
    invokeLegacyV1Operation("v1.addReaction", AddReactionResult, () => legacy.addReaction(input, context)),
  createPrivateChat: (input, context) =>
    invokeLegacyV1Operation("v1.createPrivateChat", CreatePrivateChatResult, () =>
      legacy.createPrivateChat(input, context),
    ),
  createThread: (input, context) =>
    invokeLegacyV1Operation("v1.createThread", CreateThreadResult, () => legacy.createThread(input, context)),
  deleteMessage: (input, context) =>
    invokeLegacyV1Operation("v1.deleteMessage", Schema.Undefined, () => legacy.deleteMessage(input, context)),
  getChatHistory: (input, context) =>
    invokeLegacyV1Operation("v1.getChatHistory", GetChatHistoryResult, () => legacy.getChatHistory(input, context)),
  getDialogs: (input, context) =>
    invokeLegacyV1Operation("v1.getDialogs", GetDialogsResult, () => legacy.getDialogs(input, context)),
  getPrivateChats: (input, context) =>
    invokeLegacyV1Operation("v1.getPrivateChats", GetPrivateChatsResult, () => legacy.getPrivateChats(input, context)),
  readMessages: (input, context) =>
    invokeLegacyV1Operation("v1.readMessages", ReadMessagesResult, () => legacy.readMessages(input, context)),
  sendComposeAction: (input, context) =>
    invokeLegacyV1Operation("v1.sendComposeAction", Schema.Undefined, () =>
      legacy.sendComposeAction(input, context),
    ),
  sendMessage: (input, context) =>
    invokeLegacyV1Operation("v1.sendMessage", SendMessageResult, () => legacy.sendMessage(input, context)),
  sendMessage20250509: (input, context) =>
    invokeLegacyV1Operation("v1.sendMessage20250509", SendMessage20250509Result, () =>
      legacy.sendMessage20250509(input, context),
    ),
  updateDialog: (input, context) =>
    invokeLegacyV1Operation("v1.updateDialog", UpdateDialogResult, () => legacy.updateDialog(input, context)),
})
