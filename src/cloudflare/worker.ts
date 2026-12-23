import { assertImageGenerationTrigger } from "../features/chat/services/imageGenerationIntent";
import { ImageApiError, fetchImageModels, generateImageWithProtocol, testImageConnectionWithProtocol } from "../server/imageProtocolAdapters";
import { MosslandTtsError, synthesizeMosslandSpeech } from "../server/mosslandTts";
import { ElevenLabsTtsError, synthesizeElevenLabsSpeech } from "../server/elevenLabsTts";
import { buildKnowledgeExtractionPrompt, normalizeSemanticRegistry, parseOrRepairKnowledgeExtractionOutput } from "../features/characterKnowledge/services/knowledgeExtractionProtocol";
import { buildTranslationPrompt, callTextProvider, callTextProviderWithDiagnostics, fetchTextModels, normalizeTextApiError } from "../server/textProtocolAdapters";
import { API_REQUEST_TIMEOUTS } from "../utils/fetchWithTimeout";
import { guardedFetchWithTimeout } from "../server/outboundUrlGuard";
import { CONTENT_SECURITY_POLICY } from "../core/security/contentSecurityPolicy";
import { createNeteaseMusicAdapter, isNeteaseAuthenticationError, NeteaseMusicApiError } from "../server/neteaseMusicAdapter";
import { buildNeteaseQrBindingCookie, buildNeteaseSessionCookie, buildNeteaseUpstreamCookie, clearNeteaseQrBindingCookie, clearNeteaseSessionCookie, clearNeteaseUpstreamCookie, getNeteaseUpstreamCookie, getNeteaseUpstreamId, isNeteaseQrConsumed, markNeteaseQrConsumed, verifyNeteaseQrBinding } from "../server/neteaseMusicSession";
import { safeErrorMessage, upstreamErrorExcerpt } from "../server/errorRedaction";
import { getNeteaseUpstreamPool, parseNeteaseUpstreamUrls } from "../server/neteaseUpstreamPool";
import { McpProxyError, proxyMcpRequest } from "../server/mcpProxy";
import { handleHotSearchMcp } from "../server/hotSearchMcp";
import { ACCESS_TOKEN_UNAUTHORIZED_BODY, isAccessTokenAuthorized } from "../server/accessToken";

interface Env {
  ASSETS: { fetch(request: Request): Promise<Response> };
  NETEASE_API_BASE_URL?: string;
  NETEASE_API_BASE_URLS?: string;
  /** HMAC secret for QR-login browser binding; set it so binding survives isolate changes. */
  NETEASE_QR_BINDING_SECRET?: string;
  /** When set, /api proxy routes require this token (x-access-token header). */
  FANFANJI_ACCESS_TOKEN?: string;
}

function json(body: unknown, status = 200) {
  return Response.json(body, { status, headers: { "Cache-Control": "no-store", "Content-Security-Policy": CONTENT_SECURITY_POLICY } });
}

function jsonWithHeaders(body: unknown, status = 200, extraHeaders: Record<string, string> = {}) {
  return Response.json(body, { status, headers: { "Cache-Control": "no-store", "Content-Security-Policy": CONTENT_SECURITY_POLICY, ...extraHeaders } });
}

function jsonWithCookies(body: unknown, status: number, cookies: string[]) {
  const response = jsonWithHeaders(body, status);
  const headers = new Headers(response.headers);
  cookies.forEach((cookie) => headers.append("Set-Cookie", cookie));
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

function withSecurityHeaders(response: Response): Response {
  const headers = new Headers(response.headers);
  headers.set("Content-Security-Policy", CONTENT_SECURITY_POLICY);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

async function requestBody(request: Request): Promise<Record<string, unknown> | null> {
  try {
    const payload: unknown = await request.json();
    return payload && typeof payload === "object" && !Array.isArray(payload)
      ? payload as Record<string, unknown>
      : null;
  } catch {
    return null;
  }
}

function errorResponse(error: unknown, fallbackCode: string, fallbackMessage: string) {
  const imageError = error instanceof ImageApiError ? error : null;
  const status = imageError?.status || 400;
  const message = safeErrorMessage(error, fallbackMessage);
  return json({ success: false, code: imageError?.code || fallbackCode, error: message }, status);
}

function textErrorResponse(error: unknown, fallbackMessage: string) {
  const normalized = normalizeTextApiError(error, fallbackMessage);
  return json({ success: false, code: normalized.code, reason: normalized.reason, origin: normalized.origin, requestId: normalized.requestId, error: normalized.message }, normalized.status);
}

function neteaseErrorResponse(error: unknown, fallbackMessage: string) {
  if (isNeteaseAuthenticationError(error)) {
    return json({ success: false, code: "netease_not_authenticated", error: "网易云登录已失效，请重新扫码连接。" }, 401);
  }
  const typed = error instanceof NeteaseMusicApiError ? error : null;
  const status = typed?.status && typed.status >= 400 && typed.status < 600 ? typed.status : 502;
  const code = status === 429 ? "netease_rate_limited" : typed?.code || "netease-provider";
  const headers = typed?.retryAfterSeconds !== undefined ? { "Retry-After": String(typed.retryAfterSeconds) } : {};
  return jsonWithHeaders({ success: false, code, error: safeErrorMessage(error, fallbackMessage) }, status, headers);
}

const textInput = (body: Record<string, unknown>, message: string, systemInstruction?: string, temperature?: number) => ({
  message,
  history: Array.isArray(body.history) ? body.history as any[] : [],
  systemInstruction,
  apiKey: String(body.apiKey || ""),
  model: String(body.model || ""),
  apiEndpoint: typeof body.apiEndpoint === "string" ? body.apiEndpoint : undefined,
  temperature,
  streamCompatible: body.streamCompatible === true,
  timeoutMs: typeof body.timeoutMs === "number" ? body.timeoutMs : undefined,
  maxOutputTokens: typeof body.maxOutputTokens === "number" ? body.maxOutputTokens : undefined,
  responseFormat: body.responseFormat === "json_object" ? "json_object" as const : undefined,
  imageDataUrl: typeof body.imageDataUrl === "string" && body.imageDataUrl.startsWith("data:image/") ? body.imageDataUrl : undefined,
});

async function synthesizeMinimax(body: Record<string, unknown>): Promise<Response> {
  const apiKey = String(body.apiKey || "").trim();
  const groupId = String(body.groupId || "").trim();
  if (!apiKey || !groupId) return json({ error: "请填写 MiniMax API Key 和 Group ID。" }, 400);
  const response = await guardedFetchWithTimeout(`https://api.minimax.chat/v1/t2a_v2?GroupId=${encodeURIComponent(groupId)}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      model: String(body.model || "speech-2.8-hd"), text: String(body.text || ""), stream: false,
      voice_setting: { voice_id: String(body.voiceId || "female-shaonv"), speed: Number(body.speed ?? 1), vol: Number(body.vol ?? 1), pitch: Number(body.pitch ?? 0) },
      audio_setting: { sample_rate: 32000, bitrate: 128000, format: "mp3" },
    }),
  }, API_REQUEST_TIMEOUTS.speechSynthesis);
  const data: any = await response.json().catch(() => null);
  if (!response.ok || !data?.data?.audio) return json({ error: upstreamErrorExcerpt(String(data?.base_resp?.status_msg || data?.error || "MiniMax 未返回音频。"), [apiKey]) }, response.ok ? 502 : response.status);
  const value = String(data.data.audio);
  let bytes: Uint8Array;
  if (/^[0-9a-f]+$/i.test(value)) bytes = Uint8Array.from({ length: value.length / 2 }, (_, index) => parseInt(value.slice(index * 2, index * 2 + 2), 16));
  else {
    const binary = atob(value);
    bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
  }
  return new Response(bytes, { headers: { "Content-Type": "audio/mpeg", "Cache-Control": "no-store", "Content-Security-Policy": CONTENT_SECURITY_POLICY } });
}

/**
 * Cloudflare deployment entry point. Provider proxy routes execute in the
 * Worker; all other requests stay on static assets.
 */
export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/healthz" && request.method === "GET") {
      return json({ status: "ok", service: "fanfanji-worker", version: "0.0.0" });
    }
    const isImageRoute = url.pathname.startsWith("/api/image/");
    const isMosslandRoute = url.pathname === "/api/mossland-tts";
    const isElevenLabsRoute = url.pathname === "/api/elevenlabs-tts";
    const isTextRoute = ["/api/chat", "/api/translate", "/api/test-key", "/api/models", "/api/extract-memories", "/api/summarize-personality"].includes(url.pathname);
    const isMinimaxRoute = url.pathname === "/api/minimax-tts";
    const isNeteaseRoute = url.pathname.startsWith("/api/music/netease/");
    const isMcpRoute = url.pathname === "/api/mcp-proxy";
    const isHotSearchMcpRoute = url.pathname === "/api/hotsearch-mcp";
    if (!isImageRoute && !isMosslandRoute && !isElevenLabsRoute && !isTextRoute && !isMinimaxRoute && !isNeteaseRoute && !isMcpRoute && !isHotSearchMcpRoute) return withSecurityHeaders(await env.ASSETS.fetch(request));
    if (!isNeteaseRoute && request.method !== "POST") return json({ success: false, error: "代理接口只接受 POST 请求。" }, 405);
    const streamQueryToken = url.pathname.startsWith("/api/music/netease/tracks/") && url.pathname.endsWith("/stream")
      ? url.searchParams.get("access_token")
      : null;
    if (!isAccessTokenAuthorized(env.FANFANJI_ACCESS_TOKEN, request.headers, streamQueryToken)) {
      return json(ACCESS_TOKEN_UNAUTHORIZED_BODY, 401);
    }

    if (isNeteaseRoute) {
      const baseUrls = parseNeteaseUpstreamUrls(env.NETEASE_API_BASE_URL, env.NETEASE_API_BASE_URLS);
      if (!baseUrls.length) return json({ success: false, code: "netease_provider_not_configured", error: "网易云连接服务尚未配置。管理员需要设置 NETEASE_API_BASE_URL 或 NETEASE_API_BASE_URLS（逗号/换行分隔的网易云兼容 API 地址）后才能扫码登录和读取云端内容。" }, 503);
      const upstreamPool = getNeteaseUpstreamPool(baseUrls);
      const secureCookies = url.protocol === "https:";
      const upstreamCookie = getNeteaseUpstreamCookie(request.headers.get("Cookie"));
      const preferredUpstreamId = getNeteaseUpstreamId(request.headers.get("Cookie"));
      let selectedUpstreamId = preferredUpstreamId;
      const selectedCookies = (selectedUpstreamId: string | undefined): string[] => {
        const cookie = buildNeteaseUpstreamCookie(selectedUpstreamId, secureCookies);
        return cookie ? [cookie] : [];
      };
      if (baseUrls.length && preferredUpstreamId && !baseUrls.includes(preferredUpstreamId) && url.pathname !== "/api/music/netease/qr/create" && url.pathname !== "/api/music/netease/qr/check" && url.pathname !== "/api/music/netease/logout") {
        return jsonWithCookies({ success: false, code: "netease_session_rebind_required", error: "网易云接口地址已更换，请重新扫码连接。" }, 401, [clearNeteaseSessionCookie(secureCookies), clearNeteaseUpstreamCookie(secureCookies)]);
      }
      try {
        if (url.pathname === "/api/music/netease/qr/create" && request.method === "POST") {
          const session = await createNeteaseMusicAdapter({ baseUrls, upstreamPool }).createQrSession();
          const cookies = [buildNeteaseUpstreamCookie(session.upstreamId, secureCookies), buildNeteaseQrBindingCookie(session.key, session.upstreamId, secureCookies, env.NETEASE_QR_BINDING_SECRET)]
            .filter((cookie): cookie is string => Boolean(cookie));
          return jsonWithCookies({ success: true, key: session.key, qrUrl: session.qrUrl, qrImage: session.qrImage, status: session.status }, 200, cookies);
        }
        if (url.pathname === "/api/music/netease/qr/check" && request.method === "POST") {
          const body = await requestBody(request);
          const key = typeof body?.key === "string" ? body.key.trim() : "";
          if (!key || key.length > 256) return json({ success: false, code: "invalid_qr_key", error: "二维码 key 无效。" }, 400);
          const binding = verifyNeteaseQrBinding(request.headers.get("Cookie"), key, env.NETEASE_QR_BINDING_SECRET);
          if (!binding.ok || isNeteaseQrConsumed(key)) {
            return jsonWithCookies({ success: false, code: "netease_qr_binding_required", error: "二维码会话已失效，请重新生成二维码。" }, 401, [clearNeteaseQrBindingCookie(secureCookies)]);
          }
          if (preferredUpstreamId && !baseUrls.includes(preferredUpstreamId)) {
            return jsonWithCookies({ success: false, code: "netease_session_rebind_required", error: "网易云接口地址已更换，请重新生成二维码。" }, 401, [clearNeteaseSessionCookie(secureCookies), clearNeteaseUpstreamCookie(secureCookies)]);
          }
          const boundUpstreamId = binding.upstreamId || preferredUpstreamId;
          const session = await createNeteaseMusicAdapter({ baseUrls, upstreamPool, preferredUpstreamId: boundUpstreamId }).checkQrSession(key, { upstreamId: boundUpstreamId });
          const cookies = [buildNeteaseUpstreamCookie(session.upstreamId, secureCookies)];
          if (session.status === "authorized") {
            markNeteaseQrConsumed(key);
            cookies.push(clearNeteaseQrBindingCookie(secureCookies));
            cookies.push(buildNeteaseSessionCookie(session.sessionCookie, secureCookies));
          } else if (session.status === "expired") {
            cookies.push(clearNeteaseQrBindingCookie(secureCookies));
          }
          return jsonWithCookies({ success: true, key: session.key, status: session.status }, 200, cookies.filter((cookie): cookie is string => Boolean(cookie)));
        }
        if (url.pathname === "/api/music/netease/logout" && request.method === "POST") {
          return jsonWithCookies({ success: true }, 200, [clearNeteaseSessionCookie(secureCookies), clearNeteaseUpstreamCookie(secureCookies), clearNeteaseQrBindingCookie(secureCookies)]);
        }
        if (!upstreamCookie) return json({ success: false, code: "netease_not_authenticated", error: "请先连接网易云账号。" }, 401);
        const adapter = createNeteaseMusicAdapter({ baseUrls, upstreamPool, preferredUpstreamId, cookie: upstreamCookie, onUpstreamSelected: (upstreamId) => { selectedUpstreamId = upstreamId; } });
        const respond = (body: unknown, status = 200) => jsonWithCookies(body, status, selectedCookies(selectedUpstreamId));
        const withSelectedCookie = (response: Response): Response => {
          const cookies = selectedCookies(selectedUpstreamId);
          if (!cookies.length) return response;
          const headers = new Headers(response.headers);
          cookies.forEach((cookie) => headers.append("Set-Cookie", cookie));
          return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
        };
        if (url.pathname === "/api/music/netease/account" && request.method === "GET") {
          return respond({ success: true, account: await adapter.getAccount() });
        }
        if (url.pathname === "/api/music/netease/playlists" && request.method === "GET") {
          const account = await adapter.getAccount();
          return respond({ success: true, account, playlists: await adapter.getPlaylists(account.userId) });
        }
        const playlistMatch = url.pathname.match(/^\/api\/music\/netease\/playlists\/([^/]+)\/tracks$/);
        if (playlistMatch && request.method === "GET") {
          const limit = Math.min(200, Math.max(1, Number(url.searchParams.get("limit") || 200) || 200));
          const offset = Math.max(0, Number(url.searchParams.get("offset") || 0) || 0);
          const page = await adapter.getPlaylistTracksPage(decodeURIComponent(playlistMatch[1]), { limit, offset });
          return respond({ success: true, tracks: page.tracks, nextOffset: page.nextOffset, hasMore: page.hasMore });
        }
        if (url.pathname === "/api/music/netease/search" && request.method === "GET") {
          const keywords = url.searchParams.get("keywords")?.trim() || "";
          if (!keywords) return json({ success: false, code: "invalid_keywords", error: "搜索关键词不能为空。" }, 400);
          return respond({ success: true, tracks: await adapter.searchTracks(keywords) });
        }
        if (url.pathname === "/api/music/netease/recommendations/daily" && request.method === "GET") {
          return respond({ success: true, tracks: await adapter.getDailyRecommendations() });
        }
        const trackMatch = url.pathname.match(/^\/api\/music\/netease\/tracks\/([^/]+)\/url$/);
        if (trackMatch && request.method === "POST") {
          const body = await requestBody(request);
          const level = body?.level === "higher" || body?.level === "exhigh" ? body.level : "standard";
          const resolution = await adapter.getPlayableUrlWithUpstream(decodeURIComponent(trackMatch[1]), level);
          return respond({ success: true, track: resolution.track });
        }
        const streamMatch = url.pathname.match(/^\/api\/music\/netease\/tracks\/([^/]+)\/stream$/);
        if (streamMatch && request.method === "GET") {
          const requestedLevel = url.searchParams.get("level");
          const level: "standard" | "higher" | "exhigh" = requestedLevel === "higher" || requestedLevel === "exhigh" ? requestedLevel : "standard";
          const upstreamCookie = getNeteaseUpstreamCookie(request.headers.get("Cookie"));
          const streamed = await adapter.fetchPlayableStream(decodeURIComponent(streamMatch[1]), level, {
            headers: {
              ...(upstreamCookie ? { Cookie: upstreamCookie } : {}),
              ...(request.headers.get("Range") ? { Range: request.headers.get("Range") as string } : {}),
            },
          });
          const upstream = streamed.response;
          if (!upstream.ok && upstream.status !== 206) return json({ success: false, code: "netease_stream_failed", error: `网易云音频流请求失败（${upstream.status}）。` }, 502);
          const headers = new Headers({ "Content-Security-Policy": CONTENT_SECURITY_POLICY, "Cache-Control": "no-store" });
          for (const header of ["Content-Type", "Content-Length", "Content-Range", "Accept-Ranges"]) {
            const value = upstream.headers.get(header);
            if (value) headers.set(header, value);
          }
          if (!headers.has("Content-Type")) headers.set("Content-Type", "audio/mpeg");
          return withSelectedCookie(new Response(upstream.body, { status: upstream.status, headers }));
        }
        const lyricsMatch = url.pathname.match(/^\/api\/music\/netease\/tracks\/([^/]+)\/lyrics$/);
        if (lyricsMatch && request.method === "GET") {
          return respond({ success: true, lyrics: await adapter.getLyrics(decodeURIComponent(lyricsMatch[1])) });
        }
        return respond({ success: false, code: "netease_route_not_found", error: "未知网易云代理路径。" }, 404);
      } catch (error) {
        return neteaseErrorResponse(error, "网易云服务暂时不可用。");
      }
    }

    const body = await requestBody(request);
    if (!body) return json({ success: false, error: "代理请求格式无效。" }, 400);

    if (isMcpRoute) {
      try { return await proxyMcpRequest({ url: body.url, body: body.body, headers: body.headers }); }
      catch (error) { return json({ success: false, error: safeErrorMessage(error, "MCP 代理请求失败。") }, error instanceof McpProxyError ? error.status : 400); }
    }

    if (isHotSearchMcpRoute) return handleHotSearchMcp(body);

    if (isMinimaxRoute) return synthesizeMinimax(body);

    if (isElevenLabsRoute) {
      try {
        const result = await synthesizeElevenLabsSpeech(body);
        return new Response(result.audio, {
          headers: { "Content-Type": result.contentType, "Cache-Control": "no-store", "Content-Security-Policy": CONTENT_SECURITY_POLICY },
        });
      } catch (error) {
        const status = error instanceof ElevenLabsTtsError ? error.status : 500;
        const message = safeErrorMessage(error, "ElevenLabs 语音代理服务异常。");
        return json({ error: message }, status);
      }
    }

    if (url.pathname === "/api/chat") {
      try {
        const result = await callTextProviderWithDiagnostics({ ...textInput(body, String(body.message || ""), typeof body.systemInstruction === "string" ? body.systemInstruction : undefined, typeof body.apiTemperature === "number" ? body.apiTemperature : 0.7), tools: Array.isArray(body.tools) ? body.tools : undefined });
        return json({ text: result.text, ...(result.toolCalls ? { toolCalls: result.toolCalls } : {}), ...(result.usage ? { usage: result.usage } : {}) });
      } catch (error) { return textErrorResponse(error, "聊天 API 请求失败。"); }
    }

    if (url.pathname === "/api/translate") {
      try {
        const targetLanguage = typeof body.targetLanguage === "string" && body.targetLanguage.trim() ? body.targetLanguage : "zh-CN";
        const result = await callTextProviderWithDiagnostics(textInput(body, buildTranslationPrompt(String(body.text || ""), targetLanguage), `你是翻译助手，只输出目标语言 ${targetLanguage} 的译文。`, 0.3));
        return json({ text: result.text, ...(result.usage ? { usage: result.usage } : {}) });
      } catch (error) { return textErrorResponse(error, "翻译 API 请求失败。"); }
    }

    if (url.pathname === "/api/test-key") {
      try {
        const result = await callTextProviderWithDiagnostics(textInput(body, "Reply with OK only.", undefined, 0.1));
        return json({ success: true, message: "连接成功，所选模型可正常生成文本。", ...(result.usage ? { usage: result.usage } : {}) });
      } catch (error) { return textErrorResponse(error, "连接测试失败。"); }
    }

    if (url.pathname === "/api/models") {
      try {
        const models = await fetchTextModels({ apiKey: String(body.apiKey || ""), apiEndpoint: typeof body.apiEndpoint === "string" ? body.apiEndpoint : undefined });
        return json({ success: true, models });
      } catch (error) { return textErrorResponse(error, "模型列表获取失败。"); }
    }

    if (url.pathname === "/api/extract-memories") {
      try {
        const history = Array.isArray(body.history) ? body.history as any[] : [];
        // Plan-lifecycle signal request (wire name retained from the retired
        // V2 shadow layer for mixed-version forwarding). Offline extraction
        // never carries the signal.
        const enableV2Shadow = body.enableV2Shadow === true && body.scenario !== "offline";
        const prompt = buildKnowledgeExtractionPrompt({
          singlePass: body.singlePass === true,
          memorySettings: Array.isArray(body.memorySettings) ? body.memorySettings.filter((item: any) => item && typeof item.id === "string" && typeof item.text === "string") : [],
          semanticReview: body.semanticReview,
          identityReview: body.identityReview,
          characterName: String(body.characterName || "角色"), characterProfile: typeof body.characterProfile === "string" ? body.characterProfile : undefined,
          knownAttributes: Array.isArray(body.knownAttributes) ? body.knownAttributes.filter((item): item is string => typeof item === "string") : [],
          semanticRegistry: normalizeSemanticRegistry(body.semanticRegistry),
          knownActivities: Array.isArray(body.knownActivities) ? body.knownActivities.filter((item): item is string => typeof item === "string") : [],
          history, sourceReferenceMode: body.sourceReferenceMode === "local" ? "local" : "canonical",
          templateType: body.templateType === "delicate" ? "delicate" : "refined", scenario: body.scenario === "offline" ? "offline" : undefined,
          includePlanLifecycleSignal: enableV2Shadow,
        });
        let providerUsage: { inputTokens?: number; outputTokens?: number; totalTokens?: number } | undefined;
        const mergeProviderUsage = (usage: typeof providerUsage) => {
          if (!usage) return;
          providerUsage = {
            ...(usage.inputTokens !== undefined ? { inputTokens: (providerUsage?.inputTokens || 0) + usage.inputTokens } : {}),
            ...(usage.outputTokens !== undefined ? { outputTokens: (providerUsage?.outputTokens || 0) + usage.outputTokens } : {}),
            ...(usage.totalTokens !== undefined ? { totalTokens: (providerUsage?.totalTokens || 0) + usage.totalTokens } : {}),
          };
        };
        const firstResult = await callTextProviderWithDiagnostics({
          ...textInput(body, prompt, "你是长期记忆提取器，严格按要求输出结构化候选。", 0.5),
          allowEmptyText: true,
        });
        mergeProviderUsage(firstResult.usage);
        if(body.identityReview!==undefined){const parsed=JSON.parse(firstResult.text.trim().replace(/^```(?:json)?\s*/iu,"").replace(/\s*```$/u,""));return json({candidates:[],identityReviews:Array.isArray(parsed?.reviews)?parsed.reviews:[],...(providerUsage?{usage:providerUsage}:{})});}
        if (body.semanticReview !== undefined) {
          const review = JSON.parse(firstResult.text.trim().replace(/^```(?:json)?\s*/iu, "").replace(/\s*```$/u, ""));
          return json({ candidates: [], semanticReviews: Array.isArray(review?.reviews) ? review.reviews : [], ...(providerUsage ? { usage: providerUsage } : {}) });
        }
        const repaired = await parseOrRepairKnowledgeExtractionOutput({
          allowRepair: body.singlePass !== true,
          rawText: firstResult.text,
          allowedMessageIds: new Set(history.map((item) => String(item.id))),
          originalPrompt: prompt,
          preserveUnvalidatedSourceHints: body.sourceReferenceMode === "local" || enableV2Shadow,
          repair: async (repairPrompt) => {
            const repairResult = await callTextProviderWithDiagnostics({ ...textInput(body, repairPrompt, body.sourceReferenceMode === "local" || enableV2Shadow
            ? "你是结构化记忆修复器。只输出使用本次 M# source refs 且可验证的 JSONL，不要解释。"
            : "你是结构化记忆修复器。只输出可验证的 JSONL，不要解释。", 0.2), allowEmptyText: true });
            mergeProviderUsage(repairResult.usage);
            return repairResult.text;
          },
        });
        return json({
          text: repaired.text,
          items: repaired.candidates,
          candidates: repaired.candidates,
          structuredCandidatesV2: repaired.structuredCandidatesV2,
          v2MetadataPresent: repaired.v2MetadataPresent,
          runtimeLineageTransport: repaired.runtimeLineageTransport,
          repaired: repaired.repaired,
          ...(providerUsage ? { usage: providerUsage } : {}),
        });
      } catch (error) { return textErrorResponse(error, "记忆提取失败。"); }
    }

    if (url.pathname === "/api/summarize-personality") {
      try {
        const references = Array.isArray(body.references) ? body.references as Array<Record<string, unknown>> : [];
        if (!references.length) return json({ error: "请至少添加一条参考内容。" }, 400);
        const source = references.map((item, index) => `[参考 ${index + 1}：${String(item.title || "未命名")}]\n${String(item.content || "")}`).join("\n\n");
        const result = await callTextProviderWithDiagnostics(textInput(body, `根据以下参考资料提炼可直接作为角色系统设定的人设与说话特征。只输出设定正文。\n\n${source}`, "你是角色设定提炼专家。", 0.5));
        return json({ text: result.text, ...(result.usage ? { usage: result.usage } : {}) });
      } catch (error) { return textErrorResponse(error, "人设总结失败。"); }
    }

    if (isMosslandRoute) {
      try {
        const result = await synthesizeMosslandSpeech(body);
        return new Response(result.audio, {
          headers: { "Content-Type": result.contentType, "Cache-Control": "no-store", "Content-Security-Policy": CONTENT_SECURITY_POLICY },
        });
      } catch (error) {
        const status = error instanceof MosslandTtsError ? error.status : 500;
        const message = safeErrorMessage(error, "Mossland 语音代理服务异常。");
        return json({ error: message }, status);
      }
    }

    if (url.pathname === "/api/image/models") {
      try {
        return json({ success: true, models: await fetchImageModels(body as any) });
      } catch (error) {
        return errorResponse(error, "model-list", "无法访问图片模型列表。");
      }
    }

    if (url.pathname === "/api/image/test") {
      try {
        const result = await testImageConnectionWithProtocol({ ...body, model: body.selectedModel } as any);
        return json({ success: result.success, kind: result.kind, message: result.message });
      } catch (error) {
        return errorResponse(error, "test", "图片 API 测试失败。");
      }
    }

    if (url.pathname === "/api/image/generate") {
      try {
        assertImageGenerationTrigger(body.trigger as "manual" | "explicit-user-text" | "character-action", typeof body.userText === "string" ? body.userText : undefined, body.proactiveAuthorization === true);
        return json({ dataUrl: await generateImageWithProtocol(body as any) });
      } catch (error) {
        const imageError = error instanceof ImageApiError ? error : null;
        const status = imageError?.status || (error instanceof Error && error.message.includes("图片生成已拦截") ? 403 : 400);
        const message = safeErrorMessage(error, "图片代理服务异常。");
        return json({ code: imageError?.code || "generation", error: message }, status);
      }
    }

    return json({ success: false, error: "未知图片代理路径。" }, 404);
  },
};
