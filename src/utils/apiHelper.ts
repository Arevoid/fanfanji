import { routeCharacterTextRequest } from "../domain/character/characterTextApiRouting";
import { bindRequestModelIdentity } from "../domain/prompt/modelDirectIdentity";
// src/utils/apiHelper.ts

import {
  buildKnowledgeExtractionPrompt,
  hydrateRuntimeExtractionLineage,
  normalizeKnowledgeExtractionLineageTransport,
  parseOrRepairKnowledgeExtractionOutputWithDiagnostics,
  parseMemoryExtractionCandidateV2Output,
  parseKnowledgeExtractionOutputWithV2WithTelemetry,
  type ExtractedKnowledgeCandidatePayload,
  type KnowledgeExtractionHistoryItem,
} from "../features/characterKnowledge/services/knowledgeExtractionProtocol";
import { prepareGeminiPromptTransport, prepareOpenAiPromptTransport, toGeminiHistoryEntry, toOpenAiHistoryEntry } from "../domain/prompt/promptTransport";
import { API_REQUEST_TIMEOUTS, describeApiRequestError, fetchWithTimeout, isApiRequestError, readResponseTextWithTimeout } from "./fetchWithTimeout";
import { recordApiUsage, type ApiUsageOperation } from "../core/monitoring/apiUsageMetrics";
import {
  createAiActionId,
  withAiRequestLedger,
  type AiPurpose,
  type AiRequestUsage,
  type AiRequestLedgerInput,
  type AiRequestLedgerSession,
} from "../core/monitoring/aiRequestLedger";
import { emptyTextApiErrorDetails, parseTextApiErrorPayload, isProviderSafetyNotice, safeApiRequestId, describeTextApiFailure, proxyTextErrorOrigin, type TextApiErrorDetails, type TextApiErrorCode } from "./textApiError";
import { isStructuredOutputTelemetry, withStructuredOutputTelemetry, type StructuredOutputTelemetry } from "../features/characterKnowledge/services/structuredOutputTelemetry";

type ApiProviderUsage = AiRequestUsage;

function normalizeProviderUsage(value: unknown): ApiProviderUsage | undefined {
  if (!value || typeof value !== "object") return undefined;
  const candidate = value as Record<string, unknown>;
  const normalize = (entry: unknown): number | undefined => {
    if (typeof entry !== "number" || !Number.isFinite(entry)) return undefined;
    return Math.max(0, Math.floor(entry));
  };
  const inputTokens = normalize(candidate.inputTokens ?? candidate.prompt_tokens ?? candidate.promptTokenCount);
  const outputTokens = normalize(candidate.outputTokens ?? candidate.completion_tokens ?? candidate.candidatesTokenCount);
  const totalTokens = normalize(candidate.totalTokens ?? candidate.total_tokens ?? candidate.totalTokenCount);
  if (inputTokens === undefined && outputTokens === undefined && totalTokens === undefined) return undefined;
  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
  };
}

type AiRequestMetadata = {
  purpose?: AiPurpose;
  scenario?: string;
  logicalActionId?: string;
  parentActionId?: string;
  characterId?: string;
  relationId?: string;
  conversationId?: string;
  retryReasons?: readonly string[];
  fallbackReasons?: readonly string[];
  estimatedOutputTokens?: number;
  contextItems?: readonly string[];
};

function buildLedgerInput(defaultPurpose: AiPurpose, inputCharacters: number, metadata?: AiRequestMetadata): AiRequestLedgerInput {
  return {
    purpose: metadata?.purpose || defaultPurpose,
    logicalActionId: metadata?.logicalActionId,
    parentActionId: metadata?.parentActionId,
    characterId: metadata?.characterId,
    relationId: metadata?.relationId,
    conversationId: metadata?.conversationId,
    inputCharacters,
    estimatedInputTokens: Math.ceil(Math.max(0, inputCharacters) / 4),
    estimatedOutputTokens: metadata?.estimatedOutputTokens,
    contextItems: metadata?.contextItems,
    retryReasons: metadata?.retryReasons,
    fallbackReasons: metadata?.fallbackReasons,
  };
}

async function trackApiUsage<T>(
  operation: ApiUsageOperation,
  inputCharacters: number,
  ledgerInput: AiRequestLedgerInput,
  request: (ledger: AiRequestLedgerSession) => Promise<T>,
): Promise<T> {
  return withAiRequestLedger(ledgerInput, async (ledger) => {
    try {
      const result = await request(ledger);
      const output = typeof result === "object" && result !== null && "text" in result
        ? String((result as { text?: unknown }).text || "").length
        : 0;
      recordApiUsage({ operation, succeeded: true, inputCharacters, outputCharacters: output });
      return result;
    } catch (error) {
      recordApiUsage({ operation, succeeded: false, inputCharacters });
      throw error;
    }
  });
}

export class ApiChatError extends Error {
  readonly status?: number;
  readonly code: TextApiErrorCode;
  readonly reason?: string;
  readonly origin?: TextApiErrorDetails["origin"];
  readonly requestId?: string;

  constructor(message: string, options: { status?: number; code?: TextApiErrorCode; reason?: string; origin?: TextApiErrorDetails["origin"]; requestId?: string; cause?: unknown } = {}) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "ApiChatError";
    this.status = options.status;
    this.code = options.code || "unknown";
    this.reason = options.reason;
    this.origin = options.origin;
    this.requestId = safeApiRequestId(options.requestId);
  }
}

const isUnsupportedJsonResponseFormat=(error:unknown)=>error instanceof ApiChatError&&[400,422].includes(error.status||0)
  &&/response[_\s-]?format|responseMimeType|response_mime_type|json_object/iu.test(`${error.message} ${error.reason||""}`)
  &&/unsupported|not supported|unrecognized|unknown (?:field|parameter)|不支持/iu.test(`${error.message} ${error.reason||""}`);

const apiRequestError = (error: unknown, label: string): ApiChatError => {
  if (isApiRequestError(error, "timeout")) return new ApiChatError(describeApiRequestError(error, label), { code: "timeout", status: 504, cause: error });
  if (isApiRequestError(error, "aborted")) return new ApiChatError(describeApiRequestError(error, label), { code: "aborted", status: 499, cause: error });
  if (isApiRequestError(error, "network")) return new ApiChatError(describeApiRequestError(error, label), { code: "network", status: 503, cause: error });
  return new ApiChatError(error instanceof Error ? error.message : String(error || `${label}请求失败。`), { cause: error });
};

export const isProhibitedContentError = (error: unknown): boolean =>
  (error instanceof ApiChatError && error.code === "provider_safety")
  || /PROHIBITED_CONTENT|request blocked by Gemini API|content[_ -]?safety|content[_ -]?filter/i.test(error instanceof Error ? error.message : String(error));

// Helper to parse different models response formats
export const parseModels = (data: any): string[] | null => {
  if (!data) return null;
  if (Array.isArray(data)) {
    if (data.length > 0 && typeof data[0] === "string") return data;
    if (data.length > 0 && typeof data[0] === "object") {
      return data.map((m: any) => m.id || m.name || m.model || m.model_id).filter(Boolean);
    }
  }
  if (data.data && Array.isArray(data.data)) {
    return data.data.map((m: any) => m.id || m.name || m.model || m.model_id).filter(Boolean);
  }
  if (data.models && Array.isArray(data.models)) {
    return data.models.map((m: any) => {
      if (typeof m === "string") return m;
      const rawName = m.name || m.id || m.model || m.model_id;
      if (typeof rawName === "string") {
        return rawName.startsWith("models/") ? rawName.substring(7) : rawName;
      }
      return null;
    }).filter(Boolean);
  }
  return null;
};

// 1. Direct Client-side Fallbacks

// Direct Chat
async function directClientChatImpl(params: {
  message: string;
  history: any[];
  systemInstruction?: string;
  apiKey: string;
  model: string;
  apiEndpoint?: string;
  apiTemperature?: number;
  streamCompatible?: boolean;
  /** Optional caller-specific timeout, capped by the server-side adapter. */
  timeoutMs?: number;
  /** Provider output budget for long-running workflows. */
  maxOutputTokens?: number;
  responseFormat?: "json_object";
  imageDataUrl?: string;
  signal?: AbortSignal;
  tools?: readonly ApiToolDefinition[];
}): Promise<{ text: string; usage?: ApiProviderUsage; toolCalls?: ApiToolCall[] }> {
  const { message, history, systemInstruction, apiKey, model, apiEndpoint, apiTemperature, streamCompatible, timeoutMs, maxOutputTokens, imageDataUrl, signal, tools } = params;
  const requestTimeoutMs = typeof timeoutMs === "number" && Number.isFinite(timeoutMs)
    ? timeoutMs
    : API_REQUEST_TIMEOUTS.textGeneration;

  if (apiEndpoint && apiEndpoint.trim()) {
    // Custom OpenAI compatible API
    let endpointUrl = apiEndpoint.trim();
    if (!endpointUrl.endsWith("/chat/completions")) {
      endpointUrl = endpointUrl.replace(/\/+$/, "") + "/chat/completions";
    }

    const messagesPayload: any[] = [];
    const openAiPrompt = prepareOpenAiPromptTransport(history, systemInstruction, message);
    if (openAiPrompt.systemInstruction) {
      messagesPayload.push({ role: "system", content: openAiPrompt.systemInstruction });
    }
    if (openAiPrompt.history.length > 0) {
      for (const h of openAiPrompt.history) {
        messagesPayload.push(toOpenAiHistoryEntry(h));
      }
    }
    if (openAiPrompt.finalSystemInstruction) {
      messagesPayload.push({ role: "system", content: openAiPrompt.finalSystemInstruction });
    }
    const currentMessage = openAiPrompt.currentMessage ?? message;
    messagesPayload.push({ role: "user", content: imageDataUrl
      ? [{ type: "text", text: currentMessage }, { type: "image_url", image_url: { url: imageDataUrl } }]
      : currentMessage });

    const responseFetch = await fetchWithTimeout(endpointUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${apiKey}`
      },
      body: JSON.stringify({
        model: model || "deepseek-chat",
        messages: messagesPayload,
        temperature: typeof apiTemperature === "number" ? apiTemperature : 0.7,
        stream: streamCompatible || false,
        ...(streamCompatible === true ? { stream_options: { include_usage: true } } : {}),
        ...(typeof maxOutputTokens === "number" ? { max_tokens: Math.max(128, Math.floor(maxOutputTokens)) } : {})
        ,...(params.responseFormat === "json_object" ? { response_format: { type: "json_object" } } : {})
   ,...(tools && tools.length > 0 ? { tools, tool_choice: "auto" } : {})
      }),
      signal,
    }, requestTimeoutMs);

    if (!responseFetch.ok) {
      const details = parseTextApiErrorPayload(await readResponseTextWithTimeout(responseFetch, requestTimeoutMs), responseFetch.status);
      throw new ApiChatError(details.message, { status: responseFetch.status, code: details.code, reason: details.reason, origin: "provider", requestId: safeApiRequestId(responseFetch.headers.get("cf-ray") || responseFetch.headers.get("x-request-id")) });
    }

    const responseText = await readResponseTextWithTimeout(responseFetch, requestTimeoutMs);
    let aiText = "";
    let usage: ApiProviderUsage | undefined;
    const toolCalls: ApiToolCall[] = [];
    const collectToolCalls = (choices: any[]) => {
      for (const choice of choices || []) {
        const calls = choice?.message?.tool_calls || choice?.delta?.tool_calls;
        if (!Array.isArray(calls)) continue;
        for (const call of calls.slice(0, 16)) {
          const fn = call?.function;
          if (!fn || typeof fn.name !== "string") continue;
          let args: Record<string, unknown> = {};
          try { const parsed = typeof fn.arguments === "string" ? JSON.parse(fn.arguments || "{}") : fn.arguments; if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) args = parsed; } catch { /* ignore malformed provider fragments */ }
          toolCalls.push({ ...(typeof call.id === "string" ? { id: call.id } : {}), name: fn.name, arguments: args });
        }
      }
    };
    const trimmedText = responseText.trim();
    if (trimmedText.startsWith("data:") || trimmedText.includes("\ndata:")) {
      // It is a Server-Sent Events (SSE) stream
      const lines = trimmedText.split("\n");
      for (let line of lines) {
        line = line.trim();
        if (line.startsWith("data:")) {
          const dataStr = line.substring(5).trim();
          if (dataStr === "[DONE]") {
            continue;
          }
          try {
            const parsedChunk = JSON.parse(dataStr);
            usage = normalizeProviderUsage(parsedChunk.usage) || usage;
            collectToolCalls(parsedChunk.choices || []);
            const content = parsedChunk.choices?.[0]?.delta?.content || 
                            parsedChunk.choices?.[0]?.message?.content || 
                            parsedChunk.choices?.[0]?.text || "";
            aiText += content;
          } catch (e) {
            // Ignore individual chunk parsing failures
          }
        }
      }
    } else {
      try {
        const dataFetch = JSON.parse(trimmedText);
        usage = normalizeProviderUsage(dataFetch.usage);
        collectToolCalls(dataFetch.choices || []);
        const content = dataFetch.choices?.[0]?.message?.content ?? dataFetch.choices?.[0]?.text;
        aiText = Array.isArray(content)
          ? content.filter((part: any)=>typeof part==="string"||!part?.type||part.type==="text"||part.type==="output_text").map((part: any) => typeof part === "string" ? part : part?.text || "").join("")
          : typeof content === "string" ? content : "";
      } catch (jsonErr) {
        aiText = trimmedText;
      }
    }

    if (aiText.trim()) {
      return { text: aiText, ...(usage ? { usage } : {}), ...(toolCalls.length ? { toolCalls } : {}) };
    }
    const details = emptyTextApiErrorDetails();
    throw new ApiChatError(details.message, { status: 502, code: details.code, reason: details.reason });
  } else {
    // Gemini Direct client-side fetch
    const cleanModel = model || "gemini-1.5-flash";
    const modelsUrl = `https://generativelanguage.googleapis.com/v1beta/models/${cleanModel}:generateContent?key=${apiKey}`;

    const contents: any[] = [];
    const geminiPrompt = prepareGeminiPromptTransport(history, systemInstruction);
    if (geminiPrompt.history.length > 0) {
      for (const h of geminiPrompt.history) {
        const normalized = toGeminiHistoryEntry(h);
        if (!normalized) continue; // Skip empty content to avoid API validation errors
        const { role, text } = normalized;
        
        if (contents.length > 0 && contents[contents.length - 1].role === role) {
          // Merge consecutive messages with the same role
          contents[contents.length - 1].parts[0].text += "\n" + text;
        } else {
          contents.push({
            role,
            parts: [{ text }]
          });
        }
      }
    }

    // Add current user message, joining a trailing historical user bubble
    // into the same provider turn below.
    const cleanMsg = (message || "").trim();
    if (cleanMsg || imageDataUrl) {
      const currentParts: any[] = [];
      if (cleanMsg) currentParts.push({ text: cleanMsg });
      if (imageDataUrl) {
        const match = imageDataUrl.match(/^data:([^;]+);base64,(.+)$/);
        if (match) currentParts.push({ inlineData: { mimeType: match[1], data: match[2] } });
      }
      if (contents.length > 0 && contents[contents.length - 1].role === "user") {
        if (cleanMsg) contents[contents.length - 1].parts.push({ text: cleanMsg });
        if (currentParts.some((part) => part.inlineData)) contents[contents.length - 1].parts.push(...currentParts.filter((part) => part.inlineData));
      } else {
        contents.push({
          role: "user",
          parts: currentParts.length ? currentParts : [{ text: " " }]
        });
      }
    }

    if (contents.length === 0) {
      contents.push({
        role: "user",
        parts: [{ text: " " }]
      });
    }

    const responseFetch = await fetchWithTimeout(modelsUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        contents,
        generationConfig: {
          temperature: typeof apiTemperature === "number" ? apiTemperature : 0.7,
          ...(params.responseFormat === "json_object" ? { responseMimeType: "application/json" } : {}),
          ...(typeof maxOutputTokens === "number" ? { maxOutputTokens: Math.max(128, Math.floor(maxOutputTokens)) } : {})
        },
        ...(geminiPrompt.systemInstruction ? {
          systemInstruction: {
            parts: [{ text: geminiPrompt.systemInstruction }]
          }
        } : {})
      }),
      signal,
    }, requestTimeoutMs);

    const responseText = await readResponseTextWithTimeout(responseFetch, requestTimeoutMs);
    if (!responseFetch.ok) {
      const details = parseTextApiErrorPayload(responseText, responseFetch.status);
      throw new ApiChatError(details.message, { status: responseFetch.status, code: details.code, reason: details.reason, origin: "provider", requestId: safeApiRequestId(responseFetch.headers.get("cf-ray") || responseFetch.headers.get("x-request-id")) });
    }

    let dataFetch: any;
    try { dataFetch = JSON.parse(responseText); } catch {
      throw new ApiChatError("Gemini 返回了无法解析的响应。", { status: 502, code: "provider_invalid_response" });
    }
    const aiText = dataFetch.candidates?.[0]?.content?.parts?.filter((part: any) => !part?.thought).map((part: any) => part?.text || "").join("") || "";
    const usage = normalizeProviderUsage(dataFetch.usageMetadata || dataFetch.usage);
    if (aiText.trim()) {
      return { text: aiText, ...(usage ? { usage } : {}) };
    }
    const reason = dataFetch.candidates?.[0]?.finishReason || dataFetch.promptFeedback?.blockReason || "";
    const details = emptyTextApiErrorDetails(502, reason);
    throw new ApiChatError(details.message, { status: 502, code: details.code, reason: details.reason });
  }
}

async function directClientChat(params: Parameters<typeof directClientChatImpl>[0] & { singleAttempt?:boolean; ledger?: AiRequestLedgerSession; beforeAttempt?: () => boolean | Promise<boolean> }): Promise<{ text: string; usage?: ApiProviderUsage; toolCalls?: ApiToolCall[] }> {
  const { ledger, beforeAttempt, ...request } = params;
  if (beforeAttempt && !await beforeAttempt()) throw new Error("memory_migration_budget_limited");
  ledger?.markAttempt({
    provider: request.apiEndpoint?.trim() ? "custom-openai-compatible" : "google-gemini",
    model: request.model,
    endpoint: request.apiEndpoint?.trim() || "https://generativelanguage.googleapis.com/v1beta",
    transport: "browser_direct",
  });
  let result:Awaited<ReturnType<typeof directClientChatImpl>>;
  try{result=await directClientChatImpl(request);}catch(error){
    if(!params.singleAttempt&&request.responseFormat&&isUnsupportedJsonResponseFormat(error)){
      ledger?.markFallback("provider rejected JSON response format; retry without format");
      return directClientChat({...params,responseFormat:undefined});
    }
    throw error;
  }
  ledger?.recordUsage(result.usage);
  return result;
}

// Direct Models list fetch
async function directClientFetchModels(apiKey: string, apiEndpoint?: string, ledger?: AiRequestLedgerSession): Promise<string[]> {
  ledger?.markAttempt({
    provider: apiEndpoint?.trim() ? "custom-openai-compatible" : "google-gemini",
    endpoint: apiEndpoint?.trim() || "https://generativelanguage.googleapis.com/v1beta/models",
    transport: "browser_direct",
  });
  if (apiEndpoint && apiEndpoint.trim()) {
    let baseUrl = apiEndpoint.trim().replace(/\/+$/, "");
    baseUrl = baseUrl.replace(/\/chat\/completions$/, "");
    const modelsUrl = baseUrl.endsWith("/models") ? baseUrl : (baseUrl + "/models");

    const responseFetch = await fetchWithTimeout(modelsUrl, {
      method: "GET",
      headers: {
        "Authorization": `Bearer ${apiKey}`
      }
    }, API_REQUEST_TIMEOUTS.modelList);
    if (responseFetch.ok) {
      const data = await responseFetch.json();
      const parsed = parseModels(data);
      if (parsed && parsed.length > 0) return parsed;
    }
    throw new Error("无法从自定义端点解析出模型列表");
  } else {
    const modelsUrl = `https://generativelanguage.googleapis.com/v1beta/models?key=${apiKey}`;
    const responseFetch = await fetchWithTimeout(modelsUrl, {}, API_REQUEST_TIMEOUTS.modelList);
    if (responseFetch.ok) {
      const data = await responseFetch.json();
      const parsed = parseModels(data);
      if (parsed && parsed.length > 0) return parsed;
    }
    throw new Error("无法从 Gemini 接口解析模型列表");
  }
}

// 2. Exported Wrapper Functions that try Backend first, then Fallback

export type ApiChatParams = {
  singleAttempt?:boolean;
  /** Local admission gate, never serialized or sent to a provider. Runs per transport attempt. */
  beforeAttempt?: () => boolean | Promise<boolean>;
  message: string;
  history: any[];
  systemInstruction?: string;
  apiKey: string;
  model: string;
  apiEndpoint?: string;
  apiTemperature?: number;
  streamCompatible?: boolean;
  timeoutMs?: number;
  maxOutputTokens?: number;
  responseFormat?: "json_object";
  imageDataUrl?: string;
  signal?: AbortSignal;
  /** Prompt-builder scenario used to classify calls that do not provide an explicit purpose. */
  scenario?: string;
  purpose?: AiPurpose;
  parentActionId?: string;
  characterId?: string;
  relationId?: string;
  conversationId?: string;
  retryReasons?: readonly string[];
  fallbackReasons?: readonly string[];
  estimatedOutputTokens?: number;
  contextItems?: readonly string[];
  tools?: readonly ApiToolDefinition[];
};

export type ApiToolDefinition = {
  type: "function";
  function: { name: string; description?: string; parameters?: Record<string, unknown> };
};

export type ApiToolCall = { id?: string; name: string; arguments: Record<string, unknown> };

// chat wrapper
async function apiChatImpl(params: ApiChatParams & { ledger?: AiRequestLedgerSession }): Promise<{ text: string; usage?: ApiProviderUsage }> {
  const { singleAttempt, signal, timeoutMs, ledger, beforeAttempt, scenario: _scenario, contextItems: _contextItems, purpose, parentActionId, characterId, relationId, conversationId, retryReasons, fallbackReasons, estimatedOutputTokens, ...requestBody } = params;
  const providerHistory = Array.isArray(requestBody.history)
    ? requestBody.history.map((entry) => {
      if (!entry || typeof entry !== "object") return entry;
      const { contextPriority: _contextPriority, ...providerEntry } = entry;
      return providerEntry;
    })
    : requestBody.history;
  const safeRequestBody = { ...requestBody, history: providerHistory };
  const backendRequestBody = typeof timeoutMs === "number"
    ? { ...safeRequestBody, timeoutMs }
    : safeRequestBody;
  let res: Response | null = null;
  try {
    if (beforeAttempt && !await beforeAttempt()) throw new Error("memory_migration_budget_limited");
    ledger?.markAttempt({ provider: "server-proxy", model: params.model, endpoint: "/api/chat", transport: "backend_proxy" });
    res = await fetchWithTimeout("/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(backendRequestBody),
      signal,
    }, typeof timeoutMs === "number" ? timeoutMs : API_REQUEST_TIMEOUTS.textGeneration);
  } catch (err) {
    // A network failure means the optional app backend is genuinely absent.
    // Provider HTTP errors must not be retried through the browser because that
    // sends the same rejected prompt twice and hides the original status/body.
    if (singleAttempt||!isApiRequestError(err, "network")) throw apiRequestError(err, "聊天 API");
    console.warn("apiChat backend network request failed, trying client direct fallback:", err);
    ledger?.markFallback("backend network failure -> browser direct");
    try {
      return await directClientChat({ ...params, ledger });
    } catch (fallbackError) {
      if (fallbackError instanceof ApiChatError) throw fallbackError;
      if (isApiRequestError(fallbackError)) throw apiRequestError(fallbackError, "聊天 API");
      throw fallbackError;
    }
  }

  const backendTimeoutMs = typeof timeoutMs === "number" ? timeoutMs : API_REQUEST_TIMEOUTS.textGeneration;
  const responseText = await readResponseTextWithTimeout(res, backendTimeoutMs);
  const contentType = res.headers.get("content-type") || "";
  const routeMissingStatus = res.status === 404 || res.status === 405;
  const looksLikeStaticHostFallback = (/text\/html/i.test(contentType) && (routeMissingStatus || res.ok))
    || (routeMissingStatus && !responseText.trim());
  if (looksLikeStaticHostFallback) {
    if(singleAttempt)throw new ApiChatError("记忆请求接口不可用，未自动追加请求",{status:res.status});
    console.warn("apiChat backend route is unavailable on this host, trying client direct fallback");
    ledger?.markFallback("backend route missing/static host -> browser direct");
    try {
      return await directClientChat({ ...params, ledger });
    } catch (fallbackError) {
      if (fallbackError instanceof ApiChatError) throw fallbackError;
      if (isApiRequestError(fallbackError)) throw apiRequestError(fallbackError, "聊天 API");
      throw fallbackError;
    }
  }
  if (!res.ok) {
    const details = parseTextApiErrorPayload(responseText, res.status);
    const error=new ApiChatError(details.message, { status: res.status, code: details.code, reason: details.reason, origin: proxyTextErrorOrigin(responseText,details), requestId: details.requestId || safeApiRequestId(res.headers.get("cf-ray") || res.headers.get("x-request-id")) });
    if(!singleAttempt&&params.responseFormat&&isUnsupportedJsonResponseFormat(error)){
      ledger?.markFallback("provider rejected JSON response format; retry without format");
      return apiChatImpl({...params,responseFormat:undefined});
    }
    throw error;
  }

  let data: any;
  try {
    data = JSON.parse(responseText);
  } catch {
    // A successful non-JSON response is not a valid chat backend response.
    throw new ApiChatError("聊天 API 返回成功状态，但没有有效的文本响应。", { status: 502, code: "provider_invalid_response" });
  }
  if (data && (typeof data.text === "string" || Array.isArray(data.toolCalls)) && (data.text?.trim() || data.toolCalls?.length)) {
    const usage = normalizeProviderUsage(data.usage);
    ledger?.recordUsage(usage);
    return { text: typeof data.text === "string" ? data.text : "", ...(Array.isArray(data.toolCalls) ? { toolCalls: data.toolCalls } : {}), ...(usage ? { usage } : {}) };
  }
  if (data?.error) {
    const details = parseTextApiErrorPayload(responseText, res.status || 502);
    throw new ApiChatError(details.message, { status: res.status || 502, code: details.code, reason: details.reason });
  }
  throw new ApiChatError("聊天 API 返回成功状态，但没有有效的文本响应。", { status: 502, code: "provider_empty" });
}

export async function apiChat(params: ApiChatParams): Promise<{ text: string }> {
  params = routeCharacterTextRequest(params);
  params={...params,systemInstruction:bindRequestModelIdentity(params.systemInstruction,params.model)};
  const inputCharacters = params.message.length
    + String(params.systemInstruction || "").length
    + params.history.reduce((total, entry) => total + String(entry?.text || entry?.content || "").length, 0);
  const defaultPurpose: AiPurpose = params.scenario === "offline-story" ? "offline_story_generate" : "chat_reply";
  return trackApiUsage("chat", inputCharacters, buildLedgerInput(defaultPurpose, inputCharacters, {
    ...params,
    estimatedOutputTokens: typeof params.maxOutputTokens === "number" ? params.maxOutputTokens : undefined,
  }), (ledger) => apiChatImpl({ ...params, ledger }));
}

// test key wrapper
export async function apiTestKey(params: {
  apiKey: string;
  model: string;
  apiEndpoint?: string;
}): Promise<{ success: boolean; message: string }> {
  return withAiRequestLedger({
    purpose: "api_test",
    model: params.model,
    endpoint: "/api/test-key",
    transport: "backend_proxy",
  }, async (ledger) => {
    try {
      ledger.markAttempt({ provider: "server-proxy", model: params.model, endpoint: "/api/test-key", transport: "backend_proxy" });
    const res = await fetchWithTimeout("/api/test-key", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(params),
    }, API_REQUEST_TIMEOUTS.connectionTest);
    if (res.ok) {
      const data = await res.json();
      if (data.success) {
        ledger.recordUsage(normalizeProviderUsage(data.usage));
        return { success: true, message: data.message || "连接成功" };
      } else {
        return { success: false, message: data.error || "未收到回复，请重试。" };
      }
    }
    throw new Error("后端服务不可用，尝试直连");
  } catch (err) {
    if (isApiRequestError(err) && !isApiRequestError(err, "network")) {
      return { success: false, message: describeApiRequestError(err, "连接测试") };
    }
    console.warn("apiTestKey backend failed, trying client direct fallback:", err);
    ledger.markFallback("backend test-key failure -> browser direct");
    try {
      if (params.apiEndpoint && params.apiEndpoint.trim()) {
        const result = await directClientChat({
          message: "hi",
          history: [],
          apiKey: params.apiKey,
          model: params.model,
          apiEndpoint: params.apiEndpoint,
          apiTemperature: 0.1,
          ledger,
        });
        if (result.text) {
          return { success: true, message: "自定义API接口连通成功！有效握手。" };
        }
      } else {
        const result = await directClientChat({
          message: "Hi, this is a test connection.",
          history: [],
          apiKey: params.apiKey,
          model: params.model || "gemini-1.5-flash",
          apiTemperature: 0.1,
          ledger,
        });
        if (result.text) {
          return { success: true, message: "连接成功！您的 Gemini API Key 有效且畅通。" };
        }
      }
      return { success: false, message: "连接失败，请确认 API Key 是否正确，或网络是否可以访问。" };
    } catch (fallbackErr: any) {
      return { success: false, message: isApiRequestError(fallbackErr)
        ? describeApiRequestError(fallbackErr, "连接测试")
        : fallbackErr.message || "直连也失败，请检查网络和 API 配置。" };
    }
    }
  });
}

// models wrapper
export async function apiFetchModels(params: {
  apiKey: string;
  apiEndpoint?: string;
}): Promise<string[]> {
  return withAiRequestLedger({
    purpose: "model_list",
    endpoint: "/api/models",
    transport: "backend_proxy",
  }, async (ledger) => {
    try {
      ledger.markAttempt({ provider: "server-proxy", endpoint: "/api/models", transport: "backend_proxy" });
    const res = await fetchWithTimeout("/api/models", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(params),
    }, API_REQUEST_TIMEOUTS.modelList);
    if (res.ok) {
      const data = await res.json();
      if (data.success && Array.isArray(data.models) && data.models.length > 0) {
        return data.models;
      }
    }
    throw new Error("后端服务不可用，尝试直连");
  } catch (err) {
    if (isApiRequestError(err) && !isApiRequestError(err, "network")) {
      throw new Error(describeApiRequestError(err, "模型列表 API"));
    }
    console.warn("apiFetchModels backend failed, trying client direct fallback:", err);
    ledger.markFallback("backend model-list failure -> browser direct");
    try {
      return await directClientFetchModels(params.apiKey, params.apiEndpoint, ledger);
    } catch (fallbackErr) {
      if (isApiRequestError(fallbackErr)) throw new Error(describeApiRequestError(fallbackErr, "模型列表 API"));
      throw fallbackErr;
    }
    }
  });
}

/** Image endpoints intentionally have no browser-direct fallback: keys and
 * trigger validation must always pass through server.ts. */
const IMAGE_PROXY_UNAVAILABLE = "图片代理服务未响应：当前部署可能未运行 server.ts。请以 npm run dev 或 npm run start 启动应用服务。";

async function readImageProxyPayload(response: Response): Promise<any | null> {
  // A static-hosting fallback often returns HTML here. Do not show its content,
  // which may contain deployment details and is not a valid proxy response.
  const raw = await response.text().catch(() => "");
  try {
    const payload: unknown = JSON.parse(raw);
    return payload && typeof payload === "object" && !Array.isArray(payload) ? payload : null;
  } catch {
    return null;
  }
}

function imageProxyUnavailableMessage(status?: number) {
  return status
    ? `图片代理服务未响应（HTTP ${status}）：${IMAGE_PROXY_UNAVAILABLE}`
    : IMAGE_PROXY_UNAVAILABLE;
}

export async function apiFetchImageModels(params: {
  apiKey: string;
  apiEndpoint: string;
  protocol?: "openai-images" | "gemini-native-image" | "imagen-text";
  geminiAuthMode?: "x-goog-api-key" | "bearer";
}): Promise<string[]> {
  let response: Response;
  try {
    response = await fetchWithTimeout("/api/image/models", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(params),
    }, API_REQUEST_TIMEOUTS.modelList);
  } catch (error) {
    if (isApiRequestError(error) && !isApiRequestError(error, "network")) {
      throw new Error(describeApiRequestError(error, "图片模型 API"));
    }
    throw new Error(imageProxyUnavailableMessage());
  }
  const data = await readImageProxyPayload(response);
  if (!data) throw new Error(imageProxyUnavailableMessage(response.status));
  if (!response.ok || !data.success || !Array.isArray(data.models)) {
    throw new Error(data.error || "无法访问图片模型列表。");
  }
  return data.models;
}

export async function apiTestImageConnection(params: {
  apiKey: string;
  apiEndpoint: string;
  selectedModel: string;
  protocol?: "openai-images" | "gemini-native-image" | "imagen-text";
  geminiAuthMode?: "x-goog-api-key" | "bearer";
}): Promise<{ success: boolean; message: string }> {
  let response: Response;
  try {
    response = await fetchWithTimeout("/api/image/test", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(params),
    }, API_REQUEST_TIMEOUTS.connectionTest);
  } catch (error) {
    if (isApiRequestError(error) && !isApiRequestError(error, "network")) {
      return { success: false, message: describeApiRequestError(error, "图片 API 连接测试") };
    }
    return { success: false, message: imageProxyUnavailableMessage() };
  }
  const data = await readImageProxyPayload(response);
  if (!data) return { success: false, message: imageProxyUnavailableMessage(response.status) };
  return { success: Boolean(response.ok && data.success), message: data.message || data.error || "图片 API 测试失败。" };
}

// extract memories wrapper
/** Same text transport as chat, followed by the existing extraction parser and repair boundary. */
async function runMemoryExtractionTextTransport(params: MemoryExtractionParams,ledger:AiRequestLedgerSession|undefined,request:typeof directClientChat):Promise<MemoryExtractionResponse>{
      const prompt = buildKnowledgeExtractionPrompt({
        singlePass:params.singlePass,memorySettings:params.memorySettings,
        semanticReview: params.semanticReview,
        identityReview: params.identityReview,
        characterName: params.characterName,
        characterProfile: params.characterProfile,
        knownAttributes: params.knownAttributes,
        semanticRegistry: params.semanticRegistry,
        knownActivities: params.knownActivities,
        history: params.history,
        templateType: params.templateType,
        scenario: params.scenario,
        sourceReferenceMode: params.sourceReferenceMode,
        includePlanLifecycleSignal: params.enableV2Shadow,
      });

      const result = await request({
        singleAttempt:params.singlePass,
        timeoutMs: params.scenario === "immediate-summary" ? 180_000 : API_REQUEST_TIMEOUTS.memoryTask,
        message: prompt,
        history: [],
        apiKey: params.apiKey,
        model: params.model,
        apiEndpoint: params.apiEndpoint,
        apiTemperature: 0.5,
        ledger,
        streamCompatible: params.streamCompatible,
        maxOutputTokens: 8192,
        systemInstruction: params.apiEndpoint && params.apiEndpoint.trim()
          ? params.sourceReferenceMode === "local"
            ? "你是长期知识候选提取器。严格输出 JSONL，并为每条候选提供本次请求的 M# source refs 和原文 evidenceQuote。"
            : "你是长期知识候选提取器。严格输出 JSONL，并为每条候选提供精确 sourceMessageIds 和原文 evidenceQuote。"
          : undefined
      });

      const aiText = result.text || "";
      if(params.identityReview!==undefined){const parsed=JSON.parse(aiText.trim().replace(/^```(?:json)?\s*/iu,"").replace(/\s*```$/u,""));return {text:"",items:[],candidates:[],identityReviews:Array.isArray(parsed?.reviews)?parsed.reviews:[]};}
      if (params.semanticReview !== undefined) {
        const review = JSON.parse(aiText.trim().replace(/^```(?:json)?\s*/iu, "").replace(/\s*```$/u, ""));
        return { text: "", items: [], candidates: [], semanticReviews: Array.isArray(review?.reviews) ? review.reviews : [] };
      }
      const repaired = await parseOrRepairKnowledgeExtractionOutputWithDiagnostics({
        allowRepair:!params.singlePass,
        rawText: aiText,
        allowedMessageIds: new Set(params.history.map((item) => item.id)),
        originalPrompt: prompt,
        preserveUnvalidatedSourceHints: params.sourceReferenceMode === "local" || params.enableV2Shadow,
        repair: async (repairPrompt) => (await request({
          message: repairPrompt,
          history: [],
          apiKey: params.apiKey,
          model: params.model,
          apiEndpoint: params.apiEndpoint,
          apiTemperature: 0.2,
          ledger,
        streamCompatible: params.streamCompatible,
        maxOutputTokens: 8192,
          systemInstruction: params.apiEndpoint && params.apiEndpoint.trim()
            ? params.sourceReferenceMode === "local"
              ? "你是结构化记忆修复器。只输出使用本次 M# source refs 且可验证的 JSONL，不要解释。"
              : "你是结构化记忆修复器。只输出可验证的 JSONL，不要解释。"
            : undefined,
        })).text || "",
      });
      return {
        text: repaired.text,
        items: repaired.candidates,
        candidates: repaired.candidates,
        ...(repaired.structuredCandidatesV2.length ? { structuredCandidatesV2: repaired.structuredCandidatesV2 } : {}),
        ...(repaired.v2MetadataPresent ? { v2MetadataPresent: true } : {}),
        ...(repaired.runtimeLineageTransport.legacy.length || repaired.runtimeLineageTransport.v2.length
          ? { runtimeLineageTransport: repaired.runtimeLineageTransport }
          : {}),
        structuredOutputTelemetry: repaired.structuredOutputTelemetry,
      };

}

async function apiExtractMemoriesImpl(params: {
  singlePass?:boolean;
  memorySettings?:readonly {id:string;text:string}[];
  identityReview?: readonly {index:number;statement:string;currentText:string;recoverCandidate?:boolean;sourceMessageIds?:readonly string[]}[];
  semanticReview?: readonly import("../domain/characterKnowledge/semanticTransitionReview").SemanticTransitionProposal[];
  semanticRegistry?: readonly { id: string; statement: string; subject: string; condition?: string; value?: string }[];
  knownAttributes?: readonly string[];
  knownActivities?: readonly string[];
  history: KnowledgeExtractionHistoryItem[];
  characterName: string;
  characterProfile?: string;
  streamCompatible?: boolean;
  apiKey: string;
  model: string;
  apiEndpoint?: string;
  templateType?: "refined" | "delicate";
  sourceReferenceMode?: "canonical" | "local";
  /** Offline continuations need factual handoff summaries, not screenplay prose. */
  scenario?: "offline" | "immediate-summary";
  characterId?: string;
  relationId?: string;
  conversationId?: string;
  parentActionId?: string;
  /** Wire name for the plan-lifecycle signal request; see memoryTypes. */
  enableV2Shadow?: boolean;
  purpose?: AiPurpose;
  /** Internal accounting lineage; never sent to the Provider. */
  logicalActionId?: string;
  ledger?: AiRequestLedgerSession;
}): Promise<{
  text: string;
  semanticReviews?: unknown[];
  identityReviews?: unknown[];
  items: ExtractedKnowledgeCandidatePayload[];
  candidates?: ExtractedKnowledgeCandidatePayload[];
  structuredCandidatesV2?: import("../domain/memory/memoryExtractionSchema").MemoryExtractionCandidateV2[];
  v2MetadataPresent?: boolean;
  /** Backend-only transient sidecar; hydrated into the parser WeakMap then discarded. */
  runtimeLineageTransport?: import("../features/characterKnowledge/services/knowledgeExtractionProtocol").KnowledgeExtractionLineageTransport;
  structuredOutputTelemetry?: StructuredOutputTelemetry;
  error?: string;
  errorDetails?: { status: number; code: string; reason?:string; origin?:TextApiErrorDetails["origin"]; requestId?:string };
}> {
  const { ledger, purpose, logicalActionId, parentActionId, characterId, relationId, conversationId, ...requestBody } = params;
  if(params.scenario==="offline" || params.scenario==="immediate-summary"){
    try{return await runMemoryExtractionTextTransport(params,ledger,next=>apiChatImpl({...next,purpose:"memory_extract",characterId:params.characterId,relationId:params.relationId,conversationId:params.conversationId}));}
    catch(error){return {text:"",items:[],error:describeTextApiFailure(error),
      errorDetails:{status:error instanceof ApiChatError ? error.status || 0 : 0,code:error instanceof ApiChatError ? error.code : "unknown",
        ...(error instanceof ApiChatError ? {reason: /^[a-z0-9_-]{1,64}$/iu.test(error.reason || "") ? error.reason : undefined,origin:error.origin,requestId:error.requestId} : {})}};}
  }
  try {
    ledger?.markAttempt({ provider: "server-proxy", model: params.model, endpoint: "/api/extract-memories", transport: "backend_proxy" });
    const res = await fetchWithTimeout("/api/extract-memories", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(requestBody),
    }, API_REQUEST_TIMEOUTS.memoryTask);
    let data: any = undefined;
    try {
      data = await res.json();
    } catch {
      data = undefined;
    }
    const structuredCandidatesV2 = Array.isArray(data?.structuredCandidatesV2)
      ? parseMemoryExtractionCandidateV2Output(
        JSON.stringify(data.structuredCandidatesV2),
        new Set(params.history.map((item) => item.id)),
        params.sourceReferenceMode === "local" || params.enableV2Shadow
          ? { preserveUnvalidatedSourceHints: true, ...(params.enableV2Shadow ? { allowMissingSourceHints: true } : {}) }
          : {},
      )
      : undefined;
    const backendCandidates = Array.isArray(data?.candidates) ? data.candidates : [];
    const runtimeLineageTransport = normalizeKnowledgeExtractionLineageTransport(data?.runtimeLineageTransport);
    const structuredOutputTelemetry = isStructuredOutputTelemetry(data?.structuredOutputTelemetry)
      ? data.structuredOutputTelemetry
      : undefined;
    if (runtimeLineageTransport) {
      hydrateRuntimeExtractionLineage({
        legacy: backendCandidates.filter((candidate: unknown): candidate is object => Boolean(candidate && typeof candidate === "object")),
        v2: structuredCandidatesV2 || [],
      }, runtimeLineageTransport);
    }
    if (res.ok && (Array.isArray(data?.candidates) || structuredCandidatesV2?.length || data?.v2MetadataPresent === true)) {
      ledger?.recordUsage(normalizeProviderUsage(data?.usage));
      return {
        text: typeof data.text === "string" ? data.text : "",
        ...(params.semanticReview !== undefined && Array.isArray(data.semanticReviews) ? { semanticReviews: data.semanticReviews } : {}),
        ...(params.identityReview !== undefined && Array.isArray(data.identityReviews) ? {identityReviews:data.identityReviews}:{}),
        items: Array.isArray(data.candidates) ? data.candidates : [],
        ...(Array.isArray(data.candidates) ? { candidates: data.candidates } : {}),
        ...(structuredCandidatesV2?.length ? { structuredCandidatesV2 } : {}),
        ...(data.v2MetadataPresent === true ? { v2MetadataPresent: true } : {}),
        ...(structuredOutputTelemetry ? { structuredOutputTelemetry } : {}),
        ...(typeof data.error === "string" && data.error.trim() ? { error: data.error.trim() } : {}),
      };
    }
    const backendMessage = typeof data?.error === "string" && data.error.trim()
      ? data.error.trim()
      : typeof data?.message === "string" && data.message.trim()
        ? data.message.trim()
        : `记忆提取接口返回异常（HTTP ${res.status}）。`;
    if (!res.ok) {
      const code = typeof data?.code === "string" && /^[a-z_]{1,40}$/.test(data.code) ? data.code : "unknown";
      return { text: "", items: [], error: `${backendMessage}（HTTP ${res.status} · ${code}）`, errorDetails: { status: res.status, code } };
    }
    return { text: typeof data?.text === "string" ? data.text : "", items: [], error: backendMessage };
  } catch (err) {
    if (isApiRequestError(err) && err.kind !== "network") {
      return { text: "", items: [], error: describeApiRequestError(err, "记忆提取") };
    }
    console.warn("apiExtractMemories backend failed, trying client direct fallback:", err);
    ledger?.markFallback("backend memory extraction failure -> browser direct");
    try {
      return await runMemoryExtractionTextTransport(params,ledger,directClientChat);
    } catch (fallbackErr) {
      console.error("Direct extract memories fallback failed:", fallbackErr);
      return {
        text: "",
        items: [],
        error: isApiRequestError(fallbackErr)
          ? describeApiRequestError(fallbackErr, "记忆提取")
          : fallbackErr instanceof Error ? fallbackErr.message : "记忆提取服务不可用",
      };
    }
  }
}

export async function apiExtractMemories(params: Parameters<typeof apiExtractMemoriesImpl>[0]): Promise<Awaited<ReturnType<typeof apiExtractMemoriesImpl>>> {
  if(params.scenario==="offline" || params.scenario==="immediate-summary")params={...params,singlePass:params.singlePass!==false};
  params = routeCharacterTextRequest(params);
  const inputCharacters = params.history.reduce((total, entry) => total + String(entry.text || "").length, 0);
  const logicalActionId = params.logicalActionId || createAiActionId();
  const requestParams = routeCharacterTextRequest({ ...params, logicalActionId });
  return trackApiUsage("memory-extraction", inputCharacters, buildLedgerInput("memory_extract", inputCharacters, requestParams), async (ledger) => {
    // Normalize structural failures inside the ledger boundary so a provider
    // response containing prose is durably accounted as a failed action.
    return normalizeMemoryExtractionResponse(await apiExtractMemoriesImpl({ ...requestParams, ledger }));
  });
}

// summarize personality wrapper
async function apiSummarizePersonalityImpl(params: {
  references: any[];
  apiKey: string;
  model: string;
  apiEndpoint?: string;
  purpose?: AiPurpose;
  parentActionId?: string;
  characterId?: string;
  relationId?: string;
  conversationId?: string;
  ledger?: AiRequestLedgerSession;
}): Promise<{ text: string }> {
  const { ledger, purpose, parentActionId, characterId, relationId, conversationId, ...requestBody } = params;
  try {
    ledger?.markAttempt({ provider: "server-proxy", model: params.model, endpoint: "/api/summarize-personality", transport: "backend_proxy" });
    const res = await fetchWithTimeout("/api/summarize-personality", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(requestBody),
    }, API_REQUEST_TIMEOUTS.memoryTask);
    if (res.ok) {
      const data = await res.json();
      if (data && typeof data.text === "string") {
        ledger?.recordUsage(normalizeProviderUsage(data.usage));
        return { text: data.text };
      }
    }
    throw new Error("后端服务不可用，尝试直连");
  } catch (err) {
    if (isApiRequestError(err) && err.kind !== "network") {
      throw new Error(describeApiRequestError(err, "人设总结"));
    }
    console.warn("apiSummarizePersonality backend failed, trying client direct fallback:", err);
    ledger?.markFallback("backend personality summary failure -> browser direct");
    try {
      const referencesText = params.references
        .map((ref, idx) => `[参考卡片 ${idx + 1}: ${ref.title}]\n${ref.content}`)
        .join("\n\n");

      const prompt = `你是一个顶级角色扮演设定专家和创意作家。请你根据以下提供的关于某个人物的参考故事、对话片段、生平纪事等内容，进行深度总结、提炼并整理出一份高品质的「详细人设与说话特征 (System Instructions)」。

【参考资料内容】：
${referencesText}

【输出规范与要求】：
1. 提取出此人物的最核心性格（如冷酷、傲娇、热情、慵懒等）、说话腔调与标志性口癖（如喜欢用叹词、特定语气助词、或特定的敬语/谦称）、和核心背景习惯。
2. 采用系统设定（System Instructions）的直接陈述语气，例如：“你扮演主角叶凡，性格刚毅冷峻，说话言简意赅...”。
3. 语言要极具表现力，可以直接用于大语言模型的系统提示词，使扮演效果极其传神逼真。
4. 排除一切寒暄、解释或 markdown 包裹废话，直接给出提炼后的设定正文内容。`;

      const result = await directClientChat({
        message: prompt,
        history: [],
        apiKey: params.apiKey,
        model: params.model,
        apiEndpoint: params.apiEndpoint,
        apiTemperature: 0.5,
        ledger,
        systemInstruction: params.apiEndpoint && params.apiEndpoint.trim() 
          ? "你是一个大语言模型提示词工程设定专家，直接给提炼的人设，不带任何废话解释。"
          : undefined
      });

      return { text: result.text };
    } catch (fallbackErr: any) {
      console.error("Direct summarize personality fallback failed:", fallbackErr);
      throw new Error(isApiRequestError(fallbackErr)
        ? describeApiRequestError(fallbackErr, "人设总结")
        : fallbackErr.message || "直连总结失败");
    }
  }
}

export async function apiSummarizePersonality(params: Parameters<typeof apiSummarizePersonalityImpl>[0]): Promise<{ text: string }> {
  params = routeCharacterTextRequest(params);
  const inputCharacters = params.references.reduce((total, reference) => total + String(reference?.title || "").length + String(reference?.content || "").length, 0);
  return trackApiUsage("personality", inputCharacters, buildLedgerInput("personality_summary", inputCharacters, params), (ledger) => apiSummarizePersonalityImpl({ ...params, ledger }));
}

// translate wrapper
async function apiTranslateImpl(params: {
  text: string;
  apiKey: string;
  model: string;
  apiEndpoint?: string;
  /** Defaults to the historic Simplified Chinese behaviour. */
  targetLanguage?: string;
  /** Forum translations must never fall back to a browser-to-provider request. */
  proxyOnly?: boolean;
  purpose?: AiPurpose;
  parentActionId?: string;
  characterId?: string;
  relationId?: string;
  conversationId?: string;
  ledger?: AiRequestLedgerSession;
}): Promise<{ text: string }> {
  const { ledger, purpose, parentActionId, characterId, relationId, conversationId, ...requestBody } = params;
  let res: Response;
  try {
    ledger?.markAttempt({ provider: "server-proxy", model: params.model, endpoint: "/api/translate", transport: "backend_proxy" });
    res = await fetchWithTimeout("/api/translate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(requestBody),
    }, API_REQUEST_TIMEOUTS.textGeneration);
  } catch (err) {
    if (params.proxyOnly) {
      throw new Error(isApiRequestError(err) ? describeApiRequestError(err, "翻译") : String(err));
    }
    if (isApiRequestError(err) && err.kind !== "network") {
      throw new Error(describeApiRequestError(err, "翻译"));
    }
    console.warn("apiTranslate backend failed, trying client direct fallback:", err);
    ledger?.markFallback("backend translation failure -> browser direct");
  }

  if (res) {
    const raw = await res.text();
    const contentType = res.headers.get("content-type") || "";
    const routeMissing = res.status === 404 || res.status === 405;
    const staticFallback = (/text\/html/i.test(contentType) && (routeMissing || res.ok)) || (routeMissing && !raw.trim());
    if (res.ok && !staticFallback) {
      try {
        const data = JSON.parse(raw);
        if (data && typeof data.text === "string" && data.text.trim()) {
          ledger?.recordUsage(normalizeProviderUsage(data.usage));
          return { text: data.text };
        }
      } catch {
        throw new Error("翻译服务返回了无法解析的响应。");
      }
      throw new Error("翻译服务没有返回有效文本。");
    }
    if (!staticFallback) {
      throw new Error(`翻译 API 请求失败 (${res.status}): ${parseTextApiErrorPayload(raw, res.status).message}`);
    }
    if (params.proxyOnly) throw new Error("当前部署没有提供翻译代理路由。");
    console.warn("apiTranslate backend route is unavailable, trying client direct fallback");
    ledger?.markFallback("translation route missing/static host -> browser direct");
  }

  try {
      const targetLanguage = params.targetLanguage || "zh-CN";
      const prompt = `你是一个专业的翻译官。请将下面这段文本忠实翻译成${targetLanguage}。
      
【待翻译文本】：
${params.text}

【翻译要求】：
1. 如果该文本本身已经是简体中文或繁体中文，直接原样返回该文本，不做任何修改。
2. 尽量保留原文的语气、标点符号、动作语态（如括号内的动作或描摹描述）和行文风格。
3. 如果输入包含 [FORUM_TITLE] 或 [FORUM_BODY] 标记，必须原样保留标记，仅翻译标记后的公开文本。
4. 请直接输出翻译结果，不要包含任何多余的说明、解释或 markdown 格式包装。`;

      const result = await directClientChat({
        message: prompt,
        history: [],
        apiKey: params.apiKey,
        model: params.model,
        apiEndpoint: params.apiEndpoint,
        apiTemperature: 0.3,
        ledger,
        systemInstruction: params.apiEndpoint && params.apiEndpoint.trim()
          ? `你是翻译助手，直接输出目标语言 ${targetLanguage}，不要带任何解释。`
          : undefined
      });

      return { text: result.text };
    } catch (fallbackErr: any) {
      console.error("Direct translate fallback failed:", fallbackErr);
      throw new Error(isApiRequestError(fallbackErr)
        ? describeApiRequestError(fallbackErr, "翻译")
        : fallbackErr.message || "直连翻译失败");
  }
}

export async function apiTranslate(params: Parameters<typeof apiTranslateImpl>[0]): Promise<{ text: string }> {
  params = routeCharacterTextRequest(params);
  return trackApiUsage("translation", params.text.length, buildLedgerInput(params.purpose || "translation", params.text.length, params), (ledger) => apiTranslateImpl({ ...params, ledger }));
}

type MemoryExtractionParams = Parameters<typeof apiExtractMemories>[0];
type MemoryExtractionResponse = Awaited<ReturnType<typeof apiExtractMemories>>;

export function normalizeMemoryExtractionResponse(response: MemoryExtractionResponse): MemoryExtractionResponse {
  const hasStructuredItems = (response.items?.length || 0) > 0
    || (response.candidates?.length || 0) > 0
    || (response.structuredCandidatesV2?.length || 0) > 0
    || response.v2MetadataPresent === true;
  if (response.error || hasStructuredItems || !response.text?.trim()) return response;
  if (isProviderSafetyNotice(response.text)) return { ...response,
    error: "本次记忆提取被供应商内容安全策略拦截，旧记忆保留，未自动重试",
    errorDetails: { status: 200, code: "provider_safety" } };
  const telemetry = response.structuredOutputTelemetry
    ?? parseKnowledgeExtractionOutputWithV2WithTelemetry(response.text, new Set()).structuredOutputTelemetry;
  if (telemetry.jsonParseSucceeded && telemetry.failureReasonCode === "valid_empty"
    && telemetry.structuredEntryCount === 0) return response;
  const reason = telemetry.failureReasonCode;
  const sourceRejected = telemetry.schemaRejectReasonCode === "invalid_source_refs"
    || telemetry.schemaRejectReasonCode === "missing_source_refs" || telemetry.schemaRejectReasonCode === "missing_evidence_quote";
  const error = reason === "truncated_json" ? "记忆提取结果不完整，JSON可能被截断"
    : reason === "schema_rejected" && sourceRejected ? "记忆提取结果的来源引用或原文证据未通过校验"
    : reason === "schema_rejected" ? "记忆提取JSON缺少必要字段或字段格式不符合要求"
    : reason === "json_parse_failed" || reason === "prose_wrapper" || reason === "jsonl_no_valid_entries"
      ? "记忆提取结果不是可解析的JSON或JSONL，未通过结构校验"
      : "记忆提取模型返回了无法识别的结构化结果";
  return {
    ...response,
    structuredOutputTelemetry: telemetry,
    error,
    errorDetails: { status: 200, code: "provider_invalid_response" },
  };
}

/**
 * A dedicated extraction model may not exist on the user's custom endpoint
 * even though ordinary chat works. Retry only transport/model failures with
 * the already verified chat model; an honestly empty extraction is preserved.
 */
export async function apiExtractMemoriesWithModelFallback(
  params: MemoryExtractionParams,
  fallbackModel?: string,
  request: (nextParams: MemoryExtractionParams) => Promise<MemoryExtractionResponse> = apiExtractMemories,
): Promise<MemoryExtractionResponse> {
  const logicalActionId = params.logicalActionId || createAiActionId();
  const requestParams = routeCharacterTextRequest({ ...params, logicalActionId });
  const primary = normalizeMemoryExtractionResponse(await request(requestParams));
  const normalizedFallback = fallbackModel?.trim();
  if (primary.errorDetails?.code==="provider_safety"||params.singlePass||params.scenario==="offline"&&params.singlePass!==false||!primary.error || !normalizedFallback || normalizedFallback === requestParams.model.trim() || requestParams.model !== params.model || routeCharacterTextRequest({...requestParams,model:normalizedFallback}).model !== normalizedFallback) return primary;
  console.warn(`Memory extraction model '${params.model}' failed; retrying with the active chat model '${normalizedFallback}'.`);
  const fallbackResult = normalizeMemoryExtractionResponse(await request({ ...requestParams, model: normalizedFallback }));
  return fallbackResult.structuredOutputTelemetry
    ? { ...fallbackResult, structuredOutputTelemetry: withStructuredOutputTelemetry(fallbackResult.structuredOutputTelemetry, {
      fallbackAttempted: true,
      fallbackReasonCode: "model_fallback",
    }) }
    : fallbackResult;
}
