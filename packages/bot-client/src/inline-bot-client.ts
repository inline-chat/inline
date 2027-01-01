import type {
  BotApiEnvelope,
  BotApiError,
  BotMethodEnvelope,
  BotMethodName,
  BotMethodParamsByName,
  BotMethodResultByName,
  CreateReplyThreadParams,
  CreateThreadParams,
  CreateAgentParams,
  AnswerMessageActionParams,
  DeleteReactionParams,
  DeleteWebhookParams,
  DeleteMessageParams,
  DeleteMessagesParams,
  DeleteAgentParams,
  EditMessageActionsParams,
  ForwardMessageParams,
  ForwardMessagesParams,
  EditMessageTextParams,
  GetChatHistoryParams,
  GetChatParams,
  GetChatParticipantParams,
  GetChatParticipantCountParams,
  GetContactsParams,
  GetAgentParams,
  AddThreadParticipantParams,
  RemoveThreadParticipantParams,
  GetFileParams,
  GetMessagesParams,
  GetSpaceParams,
  GetUpdatesParams,
  InlineBotClientOptions,
  InlineBotClientMethodOptions,
  InlineBotClientRequestOptions,
  InlineBotClientResponse,
  SetMyCommandsParams,
  SetMySkillsParams,
  SendMessageParams,
  SendReactionParams,
  SendChatActionParams,
  PinMessageParams,
  UnpinMessageParams,
  SetThreadTitleParams,
  SearchMessagesParams,
  SetWebhookParams,
  UpdateAgentParams,
  UploadFileParams,
  UploadFileResult,
} from "./types.js"

const defaultBaseUrl = "https://api.inline.chat"

type BotMethodTransport = "get" | "json" | "multipart"

const botMethodTransports = {
  getMe: "get",
  getSpace: "json",
  getChat: "get",
  getChatHistory: "get",
  getMessages: "json",
  searchMessages: "json",
  createThread: "json",
  createReplyThread: "json",
  createAgent: "json",
  getAgent: "get",
  getMyAgents: "get",
  updateAgent: "json",
  deleteAgent: "json",
  getMyCommands: "get",
  setMyCommands: "json",
  deleteMyCommands: "json",
  getMySkills: "get",
  setMySkills: "json",
  deleteMySkills: "json",
  sendMessage: "json",
  editMessageText: "json",
  editMessageActions: "json",
  deleteMessage: "json",
  deleteMessages: "json",
  forwardMessage: "json",
  forwardMessages: "json",
  pinMessage: "json",
  unpinMessage: "json",
  getChatParticipant: "get",
  getChatParticipantCount: "get",
  getContacts: "get",
  addThreadParticipant: "json",
  removeThreadParticipant: "json",
  setThreadTitle: "json",
  sendReaction: "json",
  deleteReaction: "json",
  answerMessageAction: "json",
  sendChatAction: "json",
  getFile: "get",
  uploadFile: "multipart",
  getUpdates: "get",
  setWebhook: "json",
  deleteWebhook: "json",
  getWebhookInfo: "get",
} as const satisfies Record<BotMethodName, BotMethodTransport>

type BotClientMethodSurface = {
  [M in BotMethodName]: BotMethodParamsByName[M] extends undefined
    ? (options?: InlineBotClientMethodOptions) => Promise<BotMethodEnvelope<M>>
    : (
        params: BotMethodParamsByName[M],
        options?: InlineBotClientMethodOptions,
      ) => Promise<BotMethodEnvelope<M>>
}

function normalizeBaseUrl(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, "")
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

// A proxy or load balancer can answer with a non-envelope body (an HTML 502, say).
// Surface the HTTP status and a short body preview instead of an undefined error.
function nonEnvelopeError(status: number, data: unknown): BotApiError {
  const body = typeof data === "string" ? data : (JSON.stringify(data) ?? "")
  const preview = body.trim().slice(0, 200)
  return { ok: false, error_code: status, description: preview || `HTTP ${status}` }
}

function serializeQueryValue(value: unknown): string {
  if (value === null) return "null"
  if (typeof value === "string") return value
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") {
    return String(value)
  }
  return JSON.stringify(value)
}

function setQueryParams(url: URL, query: Record<string, unknown>) {
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined) continue
    url.searchParams.set(key, serializeQueryValue(value))
  }
}

/**
 * A `File` carries its name; a plain `Blob` has none. A file opened by its path has the whole path as its name,
 * and the server goes by the ending, so only a last part with one counts.
 */
function blobName(blob: Blob): string | undefined {
  const name = "name" in blob && typeof blob.name === "string" ? blob.name.split(/[\\/]/).pop() : undefined
  return name?.includes(".") ? name : undefined
}

function makeUploadFileForm(params: UploadFileParams): FormData {
  const form = new FormData()
  form.set("type", params.type)
  form.set("file", params.file, params.file_name ?? (blobName(params.file) || `upload.${params.type === "photo" ? "jpg" : "bin"}`))
  if (params.thumbnail) form.set("thumbnail", params.thumbnail, params.thumbnail_file_name ?? "thumbnail.jpg")
  if (params.width !== undefined) form.set("width", String(params.width))
  if (params.height !== undefined) form.set("height", String(params.height))
  if (params.duration !== undefined) form.set("duration", String(params.duration))
  if (params.is_animated !== undefined) form.set("is_animated", String(params.is_animated))
  if (params.has_audio !== undefined) form.set("has_audio", String(params.has_audio))
  if (params.waveform_base64 !== undefined) form.set("waveform_base64", params.waveform_base64)
  return form
}

export class InlineBotClient implements BotClientMethodSurface {
  private readonly baseUrl: string
  private readonly token: string
  private readonly authMode: "header" | "path"
  private readonly fetchImpl: typeof fetch

  constructor(options: InlineBotClientOptions) {
    this.baseUrl = normalizeBaseUrl(options.baseUrl ?? defaultBaseUrl)
    this.token = options.token
    this.authMode = options.authMode ?? "header"
    this.fetchImpl = options.fetch ?? fetch
  }

  private methodPath(method: string): string {
    if (this.authMode === "path") {
      return `/bot${this.token}/${method}`
    }
    return `/bot/${method}`
  }

  private applyAuth(headers: Headers) {
    if (this.authMode === "header") {
      headers.set("authorization", `Bearer ${this.token}`)
    }
  }

  private async fetchResponse<T>(url: URL, init: RequestInit): Promise<InlineBotClientResponse<T>> {
    const res = await this.fetchImpl(url, init)
    const contentType = res.headers.get("content-type") ?? ""
    const text = await res.text()
    let data: unknown = text
    if (contentType.includes("application/json")) {
      // A body labelled JSON that does not parse (a truncated or proxy body) stays text, so
      // method() reports it as a non-envelope error instead of throwing a raw SyntaxError.
      try {
        data = JSON.parse(text)
      } catch {}
    }

    return { status: res.status, headers: res.headers, data: data as T }
  }

  // Resolves a request path against the base URL and refuses a path that lands on another
  // origin (`//host/x`, `/\host/x`) or carries credentials, so the bot token is only ever sent
  // to the configured API. A path is always rooted, so `https://other/x` stays on the API host.
  private resolveUrl(path: string): URL {
    const base = new URL(this.baseUrl + "/")
    const normalizedPath = path.startsWith("/") ? path : `/${path}`
    const url = new URL(normalizedPath, base)
    if (url.origin !== base.origin || url.username !== "" || url.password !== "") {
      throw new TypeError(`InlineBotClient refuses to send its token outside ${base.origin}: ${JSON.stringify(path)}`)
    }
    return url
  }

  // Low-level escape hatch with auth attached.
  async requestRaw<T = unknown>(path: string, options?: InlineBotClientRequestOptions): Promise<InlineBotClientResponse<T>> {
    const url = this.resolveUrl(path)
    const method = options?.method ?? "POST"
    const headers = new Headers(options?.headers)
    this.applyAuth(headers)

    if (options?.query && isRecord(options.query)) {
      setQueryParams(url, options.query)
    }

    let body: BodyInit | undefined
    if (options?.body !== undefined) {
      headers.set("content-type", "application/json")
      body = JSON.stringify(options.body)
    }

    return this.fetchResponse<T>(url, {
      method,
      headers,
      body,
      signal: options?.signal,
    })
  }

  async methodRaw<M extends BotMethodName>(
    method: M,
    params: BotMethodParamsByName[M],
    options?: InlineBotClientMethodOptions,
  ): Promise<InlineBotClientResponse<BotApiEnvelope<BotMethodResultByName[M]>>>
  async methodRaw<T>(
    method: string,
    params?: Record<string, unknown>,
    options?: InlineBotClientMethodOptions,
  ): Promise<InlineBotClientResponse<BotApiEnvelope<T>>> {
    const methodPath = this.methodPath(method)
    const transport = botMethodTransports[method as BotMethodName]
    const postAs = options?.postAs ?? "json"

    if (transport === "multipart") {
      const headers = new Headers(options?.headers)
      this.applyAuth(headers)
      return this.fetchResponse<BotApiEnvelope<T>>(this.resolveUrl(methodPath), {
        method: "POST",
        headers,
        body: makeUploadFileForm(params as UploadFileParams),
        signal: options?.signal,
      })
    }

    const requestOptions: InlineBotClientRequestOptions = {
      method: transport === "get" ? "GET" : "POST",
      headers: options?.headers,
      signal: options?.signal,
    }

    if (transport === "get") {
      requestOptions.query = params
    } else if (postAs === "query") {
      requestOptions.query = params
    } else {
      requestOptions.body = params
    }

    return this.requestRaw<BotApiEnvelope<T>>(methodPath, requestOptions)
  }

  async method<M extends BotMethodName>(
    method: M,
    params: BotMethodParamsByName[M],
    options?: InlineBotClientMethodOptions,
  ): Promise<BotApiEnvelope<BotMethodResultByName[M]>>
  async method<T>(
    method: string,
    params?: Record<string, unknown>,
    options?: InlineBotClientMethodOptions,
  ): Promise<BotApiEnvelope<T>> {
    const res = await (this.methodRaw as (
      method: string,
      params?: Record<string, unknown>,
      options?: InlineBotClientMethodOptions,
    ) => Promise<InlineBotClientResponse<BotApiEnvelope<T>>>)(method, params, options)
    const data: unknown = res.data
    if (!isRecord(data) || typeof data.ok !== "boolean") return nonEnvelopeError(res.status, data)
    return data as BotApiEnvelope<T>
  }

  getMe(options?: InlineBotClientMethodOptions) {
    return this.method("getMe", undefined, options)
  }

  getChat(params: GetChatParams, options?: InlineBotClientMethodOptions) {
    return this.method("getChat", params, options)
  }

  getChatHistory(params: GetChatHistoryParams, options?: InlineBotClientMethodOptions) {
    return this.method("getChatHistory", params, options)
  }

  getMessages(params: GetMessagesParams, options?: InlineBotClientMethodOptions) {
    return this.method("getMessages", params, options)
  }

  searchMessages(params: SearchMessagesParams, options?: InlineBotClientMethodOptions) {
    return this.method("searchMessages", params, options)
  }

  createThread(params: CreateThreadParams, options?: InlineBotClientMethodOptions) {
    return this.method("createThread", params, options)
  }

  createReplyThread(params: CreateReplyThreadParams, options?: InlineBotClientMethodOptions) {
    return this.method("createReplyThread", params, options)
  }

  createAgent(params: CreateAgentParams, options?: InlineBotClientMethodOptions) {
    return this.method("createAgent", params, options)
  }

  getAgent(params: GetAgentParams, options?: InlineBotClientMethodOptions) {
    return this.method("getAgent", params, options)
  }

  getMyAgents(options?: InlineBotClientMethodOptions) {
    return this.method("getMyAgents", undefined, options)
  }

  updateAgent(params: UpdateAgentParams, options?: InlineBotClientMethodOptions) {
    return this.method("updateAgent", params, options)
  }

  deleteAgent(params: DeleteAgentParams, options?: InlineBotClientMethodOptions) {
    return this.method("deleteAgent", params, options)
  }

  getMyCommands(options?: InlineBotClientMethodOptions) {
    return this.method("getMyCommands", undefined, options)
  }

  getSpace(params: GetSpaceParams, options?: InlineBotClientMethodOptions) {
    return this.method("getSpace", params, options)
  }

  setMyCommands(params: SetMyCommandsParams, options?: InlineBotClientMethodOptions) {
    return this.method("setMyCommands", params, options)
  }

  deleteMyCommands(options?: InlineBotClientMethodOptions) {
    return this.method("deleteMyCommands", undefined, options)
  }

  getMySkills(options?: InlineBotClientMethodOptions) {
    return this.method("getMySkills", undefined, options)
  }

  setMySkills(params: SetMySkillsParams, options?: InlineBotClientMethodOptions) {
    return this.method("setMySkills", params, options)
  }

  deleteMySkills(options?: InlineBotClientMethodOptions) {
    return this.method("deleteMySkills", undefined, options)
  }

  sendMessage(params: SendMessageParams, options?: InlineBotClientMethodOptions) {
    return this.method("sendMessage", params, options)
  }

  editMessageText(params: EditMessageTextParams, options?: InlineBotClientMethodOptions) {
    return this.method("editMessageText", params, options)
  }

  editMessageActions(params: EditMessageActionsParams, options?: InlineBotClientMethodOptions) {
    return this.method("editMessageActions", params, options)
  }

  deleteMessage(params: DeleteMessageParams, options?: InlineBotClientMethodOptions) {
    return this.method("deleteMessage", params, options)
  }

  deleteMessages(params: DeleteMessagesParams, options?: InlineBotClientMethodOptions) {
    return this.method("deleteMessages", params, options)
  }

  forwardMessage(params: ForwardMessageParams, options?: InlineBotClientMethodOptions) {
    return this.method("forwardMessage", params, options)
  }

  forwardMessages(params: ForwardMessagesParams, options?: InlineBotClientMethodOptions) {
    return this.method("forwardMessages", params, options)
  }

  pinMessage(params: PinMessageParams, options?: InlineBotClientMethodOptions) {
    return this.method("pinMessage", params, options)
  }

  unpinMessage(params: UnpinMessageParams, options?: InlineBotClientMethodOptions) {
    return this.method("unpinMessage", params, options)
  }

  getChatParticipant(params: GetChatParticipantParams, options?: InlineBotClientMethodOptions) {
    return this.method("getChatParticipant", params, options)
  }

  getChatParticipantCount(params: GetChatParticipantCountParams, options?: InlineBotClientMethodOptions) {
    return this.method("getChatParticipantCount", params, options)
  }

  getContacts(params: GetContactsParams = {}, options?: InlineBotClientMethodOptions) {
    return this.method("getContacts", params, options)
  }

  addThreadParticipant(params: AddThreadParticipantParams, options?: InlineBotClientMethodOptions) {
    return this.method("addThreadParticipant", params, options)
  }

  removeThreadParticipant(params: RemoveThreadParticipantParams, options?: InlineBotClientMethodOptions) {
    return this.method("removeThreadParticipant", params, options)
  }

  setThreadTitle(params: SetThreadTitleParams, options?: InlineBotClientMethodOptions) {
    return this.method("setThreadTitle", params, options)
  }

  sendReaction(params: SendReactionParams, options?: InlineBotClientMethodOptions) {
    return this.method("sendReaction", params, options)
  }

  deleteReaction(params: DeleteReactionParams, options?: InlineBotClientMethodOptions) {
    return this.method("deleteReaction", params, options)
  }

  answerMessageAction(params: AnswerMessageActionParams, options?: InlineBotClientMethodOptions) {
    return this.method("answerMessageAction", params, options)
  }

  sendChatAction(params: SendChatActionParams, options?: InlineBotClientMethodOptions) {
    return this.method("sendChatAction", params, options)
  }

  getFile(params: GetFileParams, options?: InlineBotClientMethodOptions) {
    return this.method("getFile", params, options)
  }

  async uploadFile(params: UploadFileParams, options?: InlineBotClientMethodOptions): Promise<BotApiEnvelope<UploadFileResult>> {
    return this.method("uploadFile", params, options)
  }

  getUpdates(params: GetUpdatesParams = {}, options?: InlineBotClientMethodOptions) {
    return this.method("getUpdates", params, options)
  }

  setWebhook(params: SetWebhookParams, options?: InlineBotClientMethodOptions) {
    return this.method("setWebhook", params, options)
  }

  deleteWebhook(params: DeleteWebhookParams = {}, options?: InlineBotClientMethodOptions) {
    return this.method("deleteWebhook", params, options)
  }

  getWebhookInfo(options?: InlineBotClientMethodOptions) {
    return this.method("getWebhookInfo", undefined, options)
  }
}
