import express from "express";
import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import path from "path";
import { createServer as createViteServer } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { GoogleGenAI } from "@google/genai";
import dotenv from "dotenv";
import { ImageApiError, fetchImageModels, generateImageWithProtocol, testImageConnectionWithProtocol } from "./src/server/imageProtocolAdapters";
import { callTextProvider, callTextProviderWithDiagnostics, normalizeTextApiError } from "./src/server/textProtocolAdapters";
import { buildKnowledgeExtractionPrompt, normalizeSemanticRegistry, parseOrRepairKnowledgeExtractionOutputWithDiagnostics, type KnowledgeExtractionHistoryItem } from "./src/features/characterKnowledge/services/knowledgeExtractionProtocol";
import { combineStructuredOutputTelemetry, withStructuredOutputTelemetry, type StructuredOutputTelemetry } from "./src/features/characterKnowledge/services/structuredOutputTelemetry";
import {
  MEMORY_ADMISSION_CAMPAIGN_FINGERPRINT,
  MEMORY_ADMISSION_SYNTHETIC_FIXTURE_ID,
  MEMORY_ADMISSION_SYNTHETIC_PROMOTION_SCOPE,
} from "./src/features/chat/services/directChatMemoryLongEvidencePersistenceProtocol";
import { persistGovernedMemoryAdmissionEvidence } from "./scripts/memoryAdmissionEvidencePersistence";
import { prepareGeminiPromptTransport, prepareOpenAiPromptTransport, toGeminiHistoryEntry, toOpenAiHistoryEntry } from "./src/domain/prompt/promptTransport";
import { MosslandTtsError, synthesizeMosslandSpeech } from "./src/server/mosslandTts";
import { ElevenLabsTtsError, synthesizeElevenLabsSpeech } from "./src/server/elevenLabsTts";
import { API_REQUEST_TIMEOUTS } from "./src/utils/fetchWithTimeout";
import { guardedFetchWithTimeout } from "./src/server/outboundUrlGuard";
import { resolveApiKeyWithServerDefault } from "./src/server/defaultApiKey";
import { safeErrorMessage, upstreamErrorExcerpt } from "./src/server/errorRedaction";
import { CONTENT_SECURITY_POLICY } from "./src/core/security/contentSecurityPolicy";
import { assertImageGenerationTrigger } from "./src/features/chat/services/imageGenerationIntent";
import { createNeteaseMusicAdapter, isNeteaseAuthenticationError, NeteaseMusicApiError } from "./src/server/neteaseMusicAdapter";
import { buildNeteaseQrBindingCookie, buildNeteaseSessionCookie, buildNeteaseUpstreamCookie, clearNeteaseQrBindingCookie, clearNeteaseSessionCookie, clearNeteaseUpstreamCookie, getNeteaseUpstreamCookie, getNeteaseUpstreamId, isNeteaseQrConsumed, markNeteaseQrConsumed, verifyNeteaseQrBinding } from "./src/server/neteaseMusicSession";
import { getNeteaseUpstreamPool, parseNeteaseUpstreamUrls } from "./src/server/neteaseUpstreamPool";
import { McpProxyError, proxyMcpRequest } from "./src/server/mcpProxy";
import { handleHotSearchMcp } from "./src/server/hotSearchMcp";

dotenv.config();

async function startServer() {
  const app = express();
  const PORT = Number(process.env.PORT || 3000);
  const responseContentSecurityPolicy = process.env.NODE_ENV === "production"
    ? CONTENT_SECURITY_POLICY
    : CONTENT_SECURITY_POLICY.replace("script-src 'self'", "script-src 'self' 'unsafe-inline'");

  // Use JSON parsing with size limits for custom base64 wallpapers or customized avatars
  app.use(express.json({ limit: "15mb" }));
  app.use((req, res, next) => {
    const requestId = req.header("x-request-id")?.trim() || randomUUID();
    res.setHeader("x-request-id", requestId);
    res.setHeader("Content-Security-Policy", responseContentSecurityPolicy);
    res.locals.requestId = requestId;
    next();
  });
  app.get("/healthz", (_req, res) => {
    res.json({ status: "ok", service: "fanfanji", version: process.env.npm_package_version || "0.0.0" });
  });
  app.post("/api/mcp-proxy", async (req, res) => {
    try {
      const body = req.body && typeof req.body === "object" ? req.body as Record<string, unknown> : {};
      const response = await proxyMcpRequest({ url: body.url, body: body.body, headers: body.headers });
      response.headers.forEach((value, key) => res.setHeader(key, value));
      res.status(response.status).send(await response.text());
    } catch (error) {
      // Distinguish invalid client input from an unavailable upstream. The
      // latter must not be reported as a misleading 400 from the MCP client.
      const status = error instanceof McpProxyError ? error.status : 400;
      res.status(status).json({ error: safeErrorMessage(error, "MCP 代理请求失败。") });
    }
  });

  app.post("/api/hotsearch-mcp", async (req, res) => {
    const response = await handleHotSearchMcp(req.body && typeof req.body === "object" ? req.body : {});
    response.headers.forEach((value, key) => res.setHeader(key, value));
    res.status(response.status).send(await response.text());
  });

  // Dev-only evidence cutover. The route accepts only the collector's
  // already-sanitized export and writes only to the allow-listed synthetic
  // campaign. It is intentionally absent from production behavior.
  if (process.env.NODE_ENV !== "production") {
    app.post("/api/dev/memory-admission/evidence", (req, res) => {
      const body = req.body && typeof req.body === "object" ? req.body as Record<string, unknown> : {};
      const artifact = typeof body.artifact === "string" ? body.artifact : "";
      if (body.campaignFingerprint !== MEMORY_ADMISSION_CAMPAIGN_FINGERPRINT
        || body.fixtureId !== MEMORY_ADMISSION_SYNTHETIC_FIXTURE_ID
        || body.promotionScopeFingerprint !== MEMORY_ADMISSION_SYNTHETIC_PROMOTION_SCOPE
        || artifact.length === 0
        || artifact.length > 2_000_000) {
        return res.status(400).json({ success: false, status: "rejected", reason: "invalid_synthetic_evidence_request" });
      }
      const persisted = persistGovernedMemoryAdmissionEvidence({
        projectRoot: process.cwd(),
        artifactJson: artifact,
        fixtureId: MEMORY_ADMISSION_SYNTHETIC_FIXTURE_ID,
        promotionScopeFingerprint: MEMORY_ADMISSION_SYNTHETIC_PROMOTION_SCOPE,
      });
      return res.status(persisted.status === "persisted" || persisted.status === "duplicate" ? 200 : 422).json({
        success: persisted.status === "persisted" || persisted.status === "duplicate",
        status: persisted.status,
        ...(persisted.reason ? { reason: persisted.reason } : {}),
        campaignFingerprint: persisted.campaignFingerprint,
        windowFingerprint: persisted.windowFingerprint,
        artifactPath: persisted.artifactPath,
        closurePath: persisted.closurePath,
        reviewerBefore: persisted.reviewerBefore ? {
          formalSessionCount: persisted.reviewerBefore.formalSessionCount,
          extractionBatchCount: persisted.reviewerBefore.extractionBatchCount,
          validControlCount: persisted.reviewerBefore.validControlCount,
          validSuppressionCount: persisted.reviewerBefore.validSuppressionCount,
          distinctEvidenceDayCount: persisted.reviewerBefore.distinctEvidenceDayCount,
        } : null,
        reviewerAfter: persisted.reviewerAfter ? {
          formalSessionCount: persisted.reviewerAfter.formalSessionCount,
          extractionBatchCount: persisted.reviewerAfter.extractionBatchCount,
          validControlCount: persisted.reviewerAfter.validControlCount,
          validSuppressionCount: persisted.reviewerAfter.validSuppressionCount,
          distinctEvidenceDayCount: persisted.reviewerAfter.distinctEvidenceDayCount,
        } : null,
      });
    });
  }

  const neteaseSecureCookies = process.env.NODE_ENV === "production" || process.env.COOKIE_SECURE === "true";
  const getNeteaseBaseUrls = () => parseNeteaseUpstreamUrls(process.env.NETEASE_API_BASE_URL, process.env.NETEASE_API_BASE_URLS);
  const getNeteasePool = () => getNeteaseUpstreamPool(getNeteaseBaseUrls());
  const neteaseNotConfiguredMessage = "网易云连接服务尚未配置。管理员需要设置 NETEASE_API_BASE_URL 或 NETEASE_API_BASE_URLS（逗号/换行分隔的网易云兼容 API 地址）后才能扫码登录和读取云端内容。";
  const getNeteaseAdapter = (req: express.Request, res?: express.Response) => {
    const baseUrls = getNeteaseBaseUrls();
    if (!baseUrls.length) return null;
    const preferredUpstreamId = getNeteaseUpstreamId(req.headers.cookie);
    return createNeteaseMusicAdapter({
      baseUrls,
      upstreamPool: getNeteasePool(),
      preferredUpstreamId,
      cookie: getNeteaseUpstreamCookie(req.headers.cookie),
      onUpstreamSelected: (upstreamId) => {
        const cookie = buildNeteaseUpstreamCookie(upstreamId, neteaseSecureCookies);
        if (cookie && res) res.setHeader("Set-Cookie", cookie);
      },
    });
  };
  const neteaseError = (res: express.Response, error: unknown, fallback = "网易云服务暂时不可用。") => {
    if (isNeteaseAuthenticationError(error)) {
      return res.status(401).json({ success: false, code: "netease_not_authenticated", error: "网易云登录已失效，请重新扫码连接。" });
    }
    const typed = error instanceof NeteaseMusicApiError ? error : null;
    const status = typed?.status && typed.status >= 400 && typed.status < 600 ? typed.status : 502;
    if (typed?.retryAfterSeconds !== undefined) res.setHeader("Retry-After", String(typed.retryAfterSeconds));
    return res.status(status).json({ success: false, code: status === 429 ? "netease_rate_limited" : typed?.code || "netease-provider", error: safeErrorMessage(error, fallback) });
  };
  const requireNeteaseAdapter = (req: express.Request, res: express.Response) => {
    const baseUrls = getNeteaseBaseUrls();
    const preferredUpstreamId = getNeteaseUpstreamId(req.headers.cookie);
    if (baseUrls.length && preferredUpstreamId && !baseUrls.includes(preferredUpstreamId)) {
      res.setHeader("Set-Cookie", [clearNeteaseSessionCookie(neteaseSecureCookies), clearNeteaseUpstreamCookie(neteaseSecureCookies)]);
      res.status(401).json({ success: false, code: "netease_session_rebind_required", error: "网易云接口地址已更换，请重新扫码连接。" });
      return null;
    }
    const adapter = getNeteaseAdapter(req, res);
    if (!adapter) {
      res.status(503).json({ success: false, code: "netease_provider_not_configured", error: neteaseNotConfiguredMessage });
      return null;
    }
    if (!getNeteaseUpstreamCookie(req.headers.cookie)) {
      res.status(401).json({ success: false, code: "netease_not_authenticated", error: "请先连接网易云账号。" });
      return null;
    }
    return adapter;
  };

  app.post("/api/music/netease/qr/create", async (_req, res) => {
    try {
      const baseUrls = getNeteaseBaseUrls();
      if (!baseUrls.length) return res.status(503).json({ success: false, code: "netease_provider_not_configured", error: neteaseNotConfiguredMessage });
      const session = await createNeteaseMusicAdapter({ baseUrls, upstreamPool: getNeteasePool() }).createQrSession();
      // Bind the QR key to this browser: /qr/check requires the signed
      // binding cookie, so a leaked key alone cannot claim the session.
      const cookies = [buildNeteaseUpstreamCookie(session.upstreamId, neteaseSecureCookies), buildNeteaseQrBindingCookie(session.key, session.upstreamId, neteaseSecureCookies)]
        .filter((cookie): cookie is string => Boolean(cookie));
      if (cookies.length) res.setHeader("Set-Cookie", cookies);
      return res.json({ success: true, key: session.key, qrUrl: session.qrUrl, qrImage: session.qrImage, status: session.status });
    } catch (error) { return neteaseError(res, error, "网易云二维码创建失败。"); }
  });

  app.post("/api/music/netease/qr/check", async (req, res) => {
    try {
      const baseUrls = getNeteaseBaseUrls();
      const key = typeof req.body?.key === "string" ? req.body.key.trim() : "";
      if (!baseUrls.length) return res.status(503).json({ success: false, code: "netease_provider_not_configured", error: neteaseNotConfiguredMessage });
      if (!key || key.length > 256) return res.status(400).json({ success: false, code: "invalid_qr_key", error: "二维码 key 无效。" });
      const binding = verifyNeteaseQrBinding(req.headers.cookie, key);
      if (!binding.ok || isNeteaseQrConsumed(key)) {
        res.setHeader("Set-Cookie", clearNeteaseQrBindingCookie(neteaseSecureCookies));
        return res.status(401).json({ success: false, code: "netease_qr_binding_required", error: "二维码会话已失效，请重新生成二维码。" });
      }
      const providerId = binding.upstreamId || getNeteaseUpstreamId(req.headers.cookie);
      if (providerId && !baseUrls.includes(providerId)) {
        res.setHeader("Set-Cookie", [clearNeteaseSessionCookie(neteaseSecureCookies), clearNeteaseUpstreamCookie(neteaseSecureCookies)]);
        return res.status(401).json({ success: false, code: "netease_session_rebind_required", error: "网易云接口地址已更换，请重新生成二维码。" });
      }
      const session = await createNeteaseMusicAdapter({ baseUrls, upstreamPool: getNeteasePool(), preferredUpstreamId: providerId }).checkQrSession(key, { upstreamId: providerId });
      const cookies = [buildNeteaseUpstreamCookie(session.upstreamId, neteaseSecureCookies)];
      if (session.status === "authorized") {
        markNeteaseQrConsumed(key);
        cookies.push(clearNeteaseQrBindingCookie(neteaseSecureCookies));
        if (session.sessionCookie) cookies.push(buildNeteaseSessionCookie(session.sessionCookie, neteaseSecureCookies));
      } else if (session.status === "expired") {
        cookies.push(clearNeteaseQrBindingCookie(neteaseSecureCookies));
      }
      const validCookies = cookies.filter((cookie): cookie is string => Boolean(cookie));
      if (validCookies.length) res.setHeader("Set-Cookie", validCookies);
      return res.json({ success: true, key: session.key, status: session.status });
    } catch (error) { return neteaseError(res, error, "网易云二维码状态查询失败。"); }
  });

  app.post("/api/music/netease/logout", (_req, res) => {
    res.setHeader("Set-Cookie", [clearNeteaseSessionCookie(neteaseSecureCookies), clearNeteaseUpstreamCookie(neteaseSecureCookies), clearNeteaseQrBindingCookie(neteaseSecureCookies)]);
    return res.json({ success: true });
  });

  app.get("/api/music/netease/account", async (req, res) => {
    try {
      const adapter = requireNeteaseAdapter(req, res);
      if (!adapter) return;
      return res.json({ success: true, account: await adapter.getAccount() });
    } catch (error) { return neteaseError(res, error, "网易云账号信息读取失败。"); }
  });

  app.get("/api/music/netease/playlists", async (req, res) => {
    try {
      const adapter = requireNeteaseAdapter(req, res);
      if (!adapter) return;
      const account = await adapter.getAccount();
      return res.json({ success: true, account, playlists: await adapter.getPlaylists(account.userId) });
    } catch (error) { return neteaseError(res, error, "网易云歌单读取失败。"); }
  });

  app.get("/api/music/netease/playlists/:playlistId/tracks", async (req, res) => {
    try {
      const adapter = requireNeteaseAdapter(req, res);
      if (!adapter) return;
      const limit = Math.min(200, Math.max(1, Number(req.query.limit || 200) || 200));
      const offset = Math.max(0, Number(req.query.offset || 0) || 0);
      const page = await adapter.getPlaylistTracksPage(req.params.playlistId, { limit, offset });
      return res.json({ success: true, tracks: page.tracks, nextOffset: page.nextOffset, hasMore: page.hasMore });
    } catch (error) { return neteaseError(res, error, "网易云歌单歌曲读取失败。"); }
  });

  app.get("/api/music/netease/search", async (req, res) => {
    try {
      const adapter = requireNeteaseAdapter(req, res);
      if (!adapter) return;
      const keywords = typeof req.query.keywords === "string" ? req.query.keywords.trim() : "";
      if (!keywords) return res.status(400).json({ success: false, code: "invalid_keywords", error: "搜索关键词不能为空。" });
      return res.json({ success: true, tracks: await adapter.searchTracks(keywords) });
    } catch (error) { return neteaseError(res, error, "网易云搜索失败。"); }
  });

  app.get("/api/music/netease/recommendations/daily", async (req, res) => {
    try {
      const adapter = requireNeteaseAdapter(req, res);
      if (!adapter) return;
      return res.json({ success: true, tracks: await adapter.getDailyRecommendations() });
    } catch (error) { return neteaseError(res, error, "网易云每日推荐读取失败。"); }
  });

  app.post("/api/music/netease/tracks/:trackId/url", async (req, res) => {
    try {
      const adapter = requireNeteaseAdapter(req, res);
      if (!adapter) return;
      const level = req.body?.level === "higher" || req.body?.level === "exhigh" ? req.body.level : "standard";
      const resolution = await adapter.getPlayableUrlWithUpstream(req.params.trackId, level);
      return res.json({ success: true, track: resolution.track });
    } catch (error) { return neteaseError(res, error, "网易云歌曲播放地址获取失败。"); }
  });

  app.get("/api/music/netease/tracks/:trackId/stream", async (req, res) => {
    try {
      const adapter = requireNeteaseAdapter(req, res);
      if (!adapter) return;
      const level = req.query.level === "higher" || req.query.level === "exhigh" ? req.query.level : "standard";
      const upstreamCookie = getNeteaseUpstreamCookie(req.headers.cookie);
      const streamed = await adapter.fetchPlayableStream(req.params.trackId, level, {
        headers: {
          ...(upstreamCookie ? { Cookie: upstreamCookie } : {}),
          ...(typeof req.headers.range === "string" ? { Range: req.headers.range } : {}),
        },
      });
      const upstream = streamed.response;
      if (!upstream.ok && upstream.status !== 206) {
        return res.status(502).json({ success: false, code: "netease_stream_failed", error: `网易云音频流请求失败（${upstream.status}）。` });
      }
      res.status(upstream.status);
      for (const header of ["content-type", "content-length", "content-range", "accept-ranges", "cache-control"]) {
        const value = upstream.headers.get(header);
        if (value) res.setHeader(header, value);
      }
      if (!res.getHeader("content-type")) res.setHeader("content-type", "audio/mpeg");
      if (!upstream.body) return res.end();
      return Readable.fromWeb(upstream.body as never).pipe(res);
    } catch (error) { return neteaseError(res, error, "网易云音频流读取失败。"); }
  });

  app.get("/api/music/netease/tracks/:trackId/lyrics", async (req, res) => {
    try {
      const adapter = requireNeteaseAdapter(req, res);
      if (!adapter) return;
      return res.json({ success: true, lyrics: await adapter.getLyrics(req.params.trackId) });
    } catch (error) { return neteaseError(res, error, "网易云歌词读取失败。"); }
  });

  const explicitImageRequest = (text: string) => {
    const image = "(?:照片|图片|图像|相片|自拍(?:照)?)";
    const request = new RegExp(`(?:给我|给咱|发我|来|拍|生成).{0,18}${image}|(?:发|拍|生成).{0,10}${image}.{0,12}(?:给我|给咱|发我|看看)|${image}.{0,12}(?:给我|给咱|发我|看看|来一张|生成)`, "i");
    const blocked = new RegExp(`(?:不要|别|无需|不用|禁止|不想|别再|没让你|我没让你|并非|不是).{0,18}(?:发|拍|生成)?.{0,12}${image}|(?:“|"|《).{0,40}(?:发.{0,8}${image}|生成.{0,8}${image})`, "i");
    return Boolean(text?.trim()) && !blocked.test(text) && request.test(text);
  };
  // Image settings dispatch by the selected protocol. These endpoints never
  // fall back to text chat and the test endpoint never creates an image.
  app.post("/api/image/models", async (req, res) => {
    try {
      return res.json({ success: true, models: await fetchImageModels(req.body) });
    } catch (error: any) {
      return res.status(error instanceof ImageApiError && error.status ? error.status : 400).json({ success: false, code: error instanceof ImageApiError ? error.code : "model-list", error: safeErrorMessage(error, "无法访问图片模型列表。") });
    }
  });

  app.post("/api/image/test", async (req, res) => {
    try {
      const result = await testImageConnectionWithProtocol({ ...req.body, model: req.body?.selectedModel });
      return res.json({ success: result.success, kind: result.kind, message: result.message });
    } catch (error: any) {
      return res.status(error instanceof ImageApiError && error.status ? error.status : 400).json({ success: false, code: error instanceof ImageApiError ? error.code : "test", error: safeErrorMessage(error, "图片 API 测试失败。") });
    }
  });

  app.post("/api/image/generate", async (req, res) => {
    try {
      const { trigger, userText } = req.body || {};
      try {
        assertImageGenerationTrigger(trigger, String(userText || ""), req.body?.proactiveAuthorization === true);
      } catch (error: any) {
        return res.status(403).json({ error: safeErrorMessage(error, "图片生成已拦截：不是明确的用户图片请求。") });
      }
      return res.json({ dataUrl: await generateImageWithProtocol(req.body) });
    } catch (error: any) {
      return res.status(error instanceof ImageApiError && error.status ? error.status : 400).json({ code: error instanceof ImageApiError ? error.code : "generation", error: safeErrorMessage(error, "图片代理服务异常。") });
    }
  });

  // API Route: Role-play chat with Character (supports custom Endpoint, Temperature, etc.)
  app.post("/api/chat", async (req, res) => {
    try {
      const body = req.body && typeof req.body === "object" ? req.body : {};
      const result = await callTextProviderWithDiagnostics({
        message: String(body.message || ""),
        history: Array.isArray(body.history) ? body.history : [],
        systemInstruction: typeof body.systemInstruction === "string" ? body.systemInstruction : undefined,
        apiKey: resolveApiKeyWithServerDefault(body.apiKey, process.env.GEMINI_API_KEY) || "",
        model: String(body.model || ""),
        apiEndpoint: typeof body.apiEndpoint === "string" ? body.apiEndpoint : undefined,
        temperature: typeof body.apiTemperature === "number" ? body.apiTemperature : 0.7,
        streamCompatible: body.streamCompatible === true,
        timeoutMs: typeof body.timeoutMs === "number" ? body.timeoutMs : undefined,
        maxOutputTokens: typeof body.maxOutputTokens === "number" ? body.maxOutputTokens : undefined,
        responseFormat: body.responseFormat === "json_object" ? "json_object" : undefined,
        imageDataUrl: typeof body.imageDataUrl === "string" && body.imageDataUrl.startsWith("data:image/") ? body.imageDataUrl : undefined,
        tools: Array.isArray(body.tools) ? body.tools : undefined,
      });
      return res.json({ text: result.text, ...(result.toolCalls ? { toolCalls: result.toolCalls } : {}), ...(result.usage ? { usage: result.usage } : {}) });
    } catch (error: any) {
      const normalized = normalizeTextApiError(error, "聊天 API 请求失败。");
      console.error("Chat API Error:", { code: normalized.code, status: normalized.status, reason: normalized.reason, message: normalized.message });
      return res.status(normalized.status).json({ success: false, code: normalized.code, reason: normalized.reason, origin: normalized.origin, requestId: normalized.requestId, error: normalized.message });
    }
  });

  // API Route: Summarize Character Personality from References
  app.post("/api/summarize-personality", async (req, res) => {
    try {
      const { references, apiKey, model, apiEndpoint } = req.body;
      const apiKeyValue = resolveApiKeyWithServerDefault(apiKey, process.env.GEMINI_API_KEY);
      if (!apiKeyValue) {
        return res.status(400).json({
          error: "未检测到 API Key。请在手机“设置” -> “API设置”中填写您的 API Key。",
        });
      }

      if (!references || !Array.isArray(references) || references.length === 0) {
        return res.status(400).json({ error: "请至少添加一个参考内容卡片后再进行 AI 总结！" });
      }

      const referencesText = references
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

      // 1. Custom endpoint
      if (apiEndpoint && apiEndpoint.trim()) {
        let endpointUrl = apiEndpoint.trim();
        if (!endpointUrl.endsWith("/chat/completions")) {
          endpointUrl = endpointUrl.replace(/\/+$/, "") + "/chat/completions";
        }

        const targetModel = model || "deepseek-v4-flash";

        const responseFetch = await guardedFetchWithTimeout(endpointUrl, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Authorization": `Bearer ${apiKeyValue}`
          },
          body: JSON.stringify({
            model: targetModel,
            messages: [
              { role: "system", content: "你是一个角色人设总结助手，请直接输出设定，不需要废话。" },
              { role: "user", content: prompt }
            ],
            temperature: 0.6
          })
        }, API_REQUEST_TIMEOUTS.memoryTask);

        if (!responseFetch.ok) {
          const errorText = await responseFetch.text();
          return res.status(responseFetch.status).json({
            error: `中转接口总结失败 (${responseFetch.status}): ${upstreamErrorExcerpt(errorText, [apiKeyValue])}`
          });
        }

        const dataFetch = await responseFetch.json();
        const aiText = dataFetch.choices?.[0]?.message?.content || "";
        return res.json({ text: aiText, ...(dataFetch.usage ? { usage: dataFetch.usage } : {}) });
      }

      // 2. Default Gemini API
      const ai = new GoogleGenAI({
        apiKey: apiKeyValue,
        httpOptions: {
          headers: {
            "User-Agent": "aistudio-build",
          },
        },
      });

      const response = await ai.models.generateContent({
        model: model || "gemini-3.5-flash",
        contents: prompt,
        config: {
          temperature: 0.6,
        },
      });

      res.json({ text: response.text, ...(response.usageMetadata ? { usage: response.usageMetadata } : {}) });
    } catch (error: any) {
      console.error("Summarize Personality Error:", safeErrorMessage(error, "unknown error"));
      res.status(500).json({ error: safeErrorMessage(error, "AI 总结发生异常，请检查配置或稍后再试。") });
    }
  });

  // API Route: Compress dialogue memory
  app.post("/api/compress-memory", async (req, res) => {
    try {
      const { history, currentMemory, characterName, apiKey, model, apiEndpoint } = req.body;
      const apiKeyValue = resolveApiKeyWithServerDefault(apiKey, process.env.GEMINI_API_KEY);
      if (!apiKeyValue) {
        return res.status(400).json({
          error: "未检测到 API Key。请在手机“设置” -> “API设置”中填写您的 API Key。",
        });
      }

      const historyText = (history || [])
        .map((h: any) => `${h.role === "user" ? "用户" : characterName}: ${h.text || h.content}`)
        .join("\n");

      const prompt = `你是一个高超的记忆整理和压缩助手。当前你正在为角色“${characterName}”整理与用户的对话历史。
请阅读下面的对话记录，并将其提炼合并到已有的【记忆储备】中，融合成一段新的记忆（如果没有已有的，就直接将这些对话提炼）。

【已有的记忆储备】：
${currentMemory || "暂无已有记忆。"}

【新增的对话记录】：
${historyText}

【提炼与压缩要求】：
1. 提取出双方在对话中透露的关键事实、兴趣爱好、对彼此的看法、约定事项、或是情感关系进展。
2. 语言要精炼，概括性强，保持客观描述（例如：“用户喜欢喝热美式，${characterName}承诺下次做设计图时会帮其带咖啡。两人约定周末一起散步。”）。
3. 丢弃一切闲聊和无意义的寒暄，只保留对后续对话和人设有关联的核心记忆点。
4. 字数控制在350字以内。
5. 排除一切寒暄、解释或 markdown 废话，直接给出整理合并后的全新记忆设定正文。`;

      // 1. Custom endpoint
      if (apiEndpoint && apiEndpoint.trim()) {
        let endpointUrl = apiEndpoint.trim();
        if (!endpointUrl.endsWith("/chat/completions")) {
          endpointUrl = endpointUrl.replace(/\/+$/, "") + "/chat/completions";
        }

        const targetModel = model || "deepseek-v4-flash";

        const responseFetch = await guardedFetchWithTimeout(endpointUrl, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Authorization": `Bearer ${apiKeyValue}`
          },
          body: JSON.stringify({
            model: targetModel,
            messages: [
              { role: "system", content: "你是一个记忆提炼和压缩专家，直接输出提炼后的全新记忆设定正文，不带任何废话。" },
              { role: "user", content: prompt }
            ],
            temperature: 0.5
          })
        }, API_REQUEST_TIMEOUTS.memoryTask);

        if (!responseFetch.ok) {
          const errorText = await responseFetch.text();
          return res.status(responseFetch.status).json({
            error: `中转接口压缩失败 (${responseFetch.status}): ${upstreamErrorExcerpt(errorText, [apiKeyValue])}`
          });
        }

        const dataFetch = await responseFetch.json();
        const aiText = dataFetch.choices?.[0]?.message?.content || "";
        return res.json({ text: aiText, ...(dataFetch.usage ? { usage: dataFetch.usage } : {}) });
      }

      // 2. Default Gemini API
      const ai = new GoogleGenAI({
        apiKey: apiKeyValue,
        httpOptions: {
          headers: {
            "User-Agent": "aistudio-build",
          },
        },
      });

      const response = await ai.models.generateContent({
        model: model || "gemini-3.5-flash",
        contents: prompt,
        config: {
          temperature: 0.5,
        },
      });

      res.json({ text: response.text, ...(response.usageMetadata ? { usage: response.usageMetadata } : {}) });
    } catch (error: any) {
      console.error("Compress Memory Error:", safeErrorMessage(error, "unknown error"));
      res.status(500).json({ error: safeErrorMessage(error, "记忆压缩发生异常，请稍后再试。") });
    }
  });

  // API Route: Extract individual memories
  app.post("/api/extract-memories", async (req, res) => {
    try {
      const { history, characterName, characterProfile, knownAttributes, knownActivities, apiKey, model, apiEndpoint, templateType, scenario, sourceReferenceMode, enableV2Shadow } = req.body;
      const apiKeyValue = resolveApiKeyWithServerDefault(apiKey, process.env.GEMINI_API_KEY);
      if (!apiKeyValue) {
        return res.status(400).json({
          error: "未检测到 API Key。请在手机“设置” -> “API设置”中填写您的 API Key。",
        });
      }

      const safeHistory: KnowledgeExtractionHistoryItem[] = Array.isArray(history)
        ? history.filter((item: unknown): item is KnowledgeExtractionHistoryItem => {
          if (!item || typeof item !== "object") return false;
          const record = item as Record<string, unknown>;
          return typeof record.id === "string"
            && record.id.trim().length > 0
            && (record.role === "user" || record.role === "model")
            && typeof record.text === "string";
        })
        : [];
      const prompt = buildKnowledgeExtractionPrompt({
        singlePass: req.body.singlePass === true,
        memorySettings: Array.isArray(req.body.memorySettings) ? req.body.memorySettings.filter((item: any) => item && typeof item.id === "string" && typeof item.text === "string") : [],
        characterName,
        semanticReview: req.body.semanticReview,
        identityReview: req.body.identityReview,
        characterProfile: typeof characterProfile === "string" ? characterProfile : undefined,
        knownAttributes: Array.isArray(knownAttributes) ? knownAttributes.filter((item: unknown): item is string => typeof item === "string") : [],
        semanticRegistry: normalizeSemanticRegistry(req.body.semanticRegistry),
        knownActivities: Array.isArray(knownActivities) ? knownActivities.filter((item: unknown): item is string => typeof item === "string") : [],
        history: safeHistory,
        sourceReferenceMode: sourceReferenceMode === "local" ? "local" : "canonical",
        templateType: templateType === "delicate" ? "delicate" : "refined",
        scenario,
        includeV2Shadow: enableV2Shadow === true && scenario !== "offline",
      });

      let latestProviderTelemetry: StructuredOutputTelemetry | undefined;
      let providerUsage: { inputTokens?: number; outputTokens?: number; totalTokens?: number } | undefined;
      const mergeProviderUsage = (usage: typeof providerUsage) => {
        if (!usage) return;
        providerUsage = {
          ...(usage.inputTokens !== undefined ? { inputTokens: (providerUsage?.inputTokens || 0) + usage.inputTokens } : {}),
          ...(usage.outputTokens !== undefined ? { outputTokens: (providerUsage?.outputTokens || 0) + usage.outputTokens } : {}),
          ...(usage.totalTokens !== undefined ? { totalTokens: (providerUsage?.totalTokens || 0) + usage.totalTokens } : {}),
        };
      };
      const generateExtractionText = async (promptText: string, temperature: number): Promise<string> => {
        const result = await callTextProviderWithDiagnostics({
          message: promptText,
          apiKey: apiKeyValue,
          model: String(model || (apiEndpoint && apiEndpoint.trim() ? "deepseek-v4-flash" : "gemini-3.5-flash")),
          apiEndpoint: typeof apiEndpoint === "string" ? apiEndpoint : undefined,
          temperature,
          streamCompatible: req.body.streamCompatible === true,
          timeoutMs: API_REQUEST_TIMEOUTS.memoryTask,
          systemInstruction: "你是结构化长期知识提取器。只输出可验证的 JSONL，不要解释。",
          allowEmptyText: true,
        });
        latestProviderTelemetry = result.structuredOutputTelemetry;
        mergeProviderUsage(result.usage);
        return result.text;
      };

      const aiText = await generateExtractionText(prompt, 0.5);
      if(req.body.identityReview!==undefined){const parsed=JSON.parse(aiText.trim().replace(/^```(?:json)?\s*/iu,"").replace(/\s*```$/u,""));return res.json({candidates:[],identityReviews:Array.isArray(parsed?.reviews)?parsed.reviews:[],...(providerUsage?{usage:providerUsage}:{})});}
      if (req.body.semanticReview !== undefined) {
        const review = JSON.parse(aiText.trim().replace(/^```(?:json)?\s*/iu, "").replace(/\s*```$/u, ""));
        return res.json({ candidates: [], semanticReviews: Array.isArray(review?.reviews) ? review.reviews : [], ...(providerUsage ? { usage: providerUsage } : {}) });
      }
      const repaired = await parseOrRepairKnowledgeExtractionOutputWithDiagnostics({
        allowRepair: req.body.singlePass !== true,
        rawText: aiText,
        allowedMessageIds: new Set(safeHistory.map((item) => item.id)),
        originalPrompt: prompt,
        preserveUnvalidatedSourceHints: (sourceReferenceMode === "local" || enableV2Shadow === true) && scenario !== "offline",
        repair: (repairPrompt) => generateExtractionText(repairPrompt, 0.2),
      });
      const structuredOutputTelemetry = latestProviderTelemetry
        ? combineStructuredOutputTelemetry(latestProviderTelemetry, repaired.structuredOutputTelemetry)
        : repaired.structuredOutputTelemetry;
      const boundaryTelemetry = !structuredOutputTelemetry.textPresent && structuredOutputTelemetry.failureReasonCode === "valid_empty"
        ? withStructuredOutputTelemetry(structuredOutputTelemetry, {
          failureStage: structuredOutputTelemetry.responseEnvelopeKind === "unknown" ? "envelope" : "content",
          failureReasonCode: structuredOutputTelemetry.responseEnvelopeKind === "unknown"
            ? "unsupported_envelope"
            : structuredOutputTelemetry.messageContentKind === "missing" ? "missing_content" : "empty_content",
        })
        : structuredOutputTelemetry;
      res.json({
        text: repaired.text,
        items: repaired.candidates,
        candidates: repaired.candidates,
        structuredCandidatesV2: repaired.structuredCandidatesV2,
        v2MetadataPresent: repaired.v2MetadataPresent,
        runtimeLineageTransport: repaired.runtimeLineageTransport,
        repaired: repaired.repaired,
        ...(providerUsage ? { usage: providerUsage } : {}),
        ...(process.env.NODE_ENV !== "production" ? { structuredOutputTelemetry: boundaryTelemetry } : {}),
      });
    } catch (error: any) {
      console.error("Extract Memories Error:", safeErrorMessage(error, "unknown error"));
      const normalized = normalizeTextApiError(error, "提取记忆发生异常，请稍后再试。");
      res.status(normalized.status).json({
        success: false,
        code: normalized.code,
        reason: normalized.reason,
        error: normalized.message,
      });
    }
  });

  // API Route: Translate text to Chinese (if non-Chinese)
  app.post("/api/translate", async (req, res) => {
    try {
      const { text, apiKey, model, apiEndpoint, targetLanguage } = req.body;
      const apiKeyValue = resolveApiKeyWithServerDefault(apiKey, process.env.GEMINI_API_KEY);
      if (!apiKeyValue) {
        return res.status(400).json({
          error: "未检测到 API Key。请在手机“设置” -> “API设置”中填写您的 API Key。",
        });
      }

      const requestedLanguage = typeof targetLanguage === "string" && targetLanguage.trim()
        ? targetLanguage.trim()
        : "简体中文";
      const prompt = `你是一个专业的翻译官。请将下面这段文本忠实翻译成${requestedLanguage}。
      
【待翻译文本】：
${text}

【翻译要求】：
1. 如果该文本本身已经是简体中文或繁体中文，直接原样返回该文本，不做任何修改。
2. 尽量保留原文的语气、标点符号、动作语态（如括号内的动作或描摹描述）和行文风格。
3. 如果输入包含 [FORUM_TITLE] 或 [FORUM_BODY] 标记，必须原样保留标记，仅翻译标记后的公开文本。
4. 请直接输出翻译结果，不要包含任何多余的说明、解释或 markdown 格式包装。`;

      // 1. Custom endpoint
      if (apiEndpoint && apiEndpoint.trim()) {
        let endpointUrl = apiEndpoint.trim();
        if (!endpointUrl.endsWith("/chat/completions")) {
          endpointUrl = endpointUrl.replace(/\/+$/, "") + "/chat/completions";
        }

        const targetModel = model || "deepseek-v4-flash";

        const responseFetch = await guardedFetchWithTimeout(endpointUrl, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Authorization": `Bearer ${apiKeyValue}`
          },
          body: JSON.stringify({
            model: targetModel,
            messages: [
              { role: "system", content: `你是一个翻译助手，直接输出目标${requestedLanguage}，不要带任何废话和解释。` },
              { role: "user", content: prompt }
            ],
            temperature: 0.3
          })
        }, API_REQUEST_TIMEOUTS.textGeneration);

        if (!responseFetch.ok) {
          const errorText = await responseFetch.text();
          return res.status(responseFetch.status).json({
            error: `中转接口翻译失败 (${responseFetch.status}): ${upstreamErrorExcerpt(errorText, [apiKeyValue])}`
          });
        }

        const dataFetch = await responseFetch.json();
        const aiText = dataFetch.choices?.[0]?.message?.content || "";
        return res.json({ text: aiText, ...(dataFetch.usage ? { usage: dataFetch.usage } : {}) });
      }

      // 2. Default Gemini API
      const ai = new GoogleGenAI({
        apiKey: apiKeyValue,
        httpOptions: {
          headers: {
            "User-Agent": "aistudio-build",
          },
        },
      });

      const response = await ai.models.generateContent({
        model: model || "gemini-3.5-flash",
        contents: prompt,
        config: {
          temperature: 0.3,
        },
      });

      res.json({ text: response.text, ...(response.usageMetadata ? { usage: response.usageMetadata } : {}) });
    } catch (error: any) {
      console.error("Translate Error:", safeErrorMessage(error, "unknown error"));
      res.status(500).json({ error: safeErrorMessage(error, "翻译发生异常，请检查配置或稍后再试。") });
    }
  });

  // API Route: Test API connection and Key validity
  app.post("/api/test-key", async (req, res) => {
    try {
      const { apiKey, model, apiEndpoint } = req.body;
      const apiKeyValue = resolveApiKeyWithServerDefault(apiKey, process.env.GEMINI_API_KEY);
      if (!apiKeyValue) {
        return res.status(400).json({ error: "请输入 API Key" });
      }

      // 1. Test custom OpenAI-compatible endpoint
      if (apiEndpoint && apiEndpoint.trim()) {
        let endpointUrl = apiEndpoint.trim();
        if (!endpointUrl.endsWith("/chat/completions")) {
          endpointUrl = endpointUrl.replace(/\/+$/, "") + "/chat/completions";
        }

        const responseFetch = await guardedFetchWithTimeout(endpointUrl, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Authorization": `Bearer ${apiKeyValue}`
          },
          body: JSON.stringify({
            model: model || "deepseek-v4-flash",
            messages: [{ role: "user", content: "hi" }],
            temperature: 0.1,
            max_tokens: 5
          })
        }, API_REQUEST_TIMEOUTS.connectionTest);

        if (responseFetch.ok) {
          const dataFetch = await responseFetch.json();
          const message = dataFetch.choices?.[0]?.message;
          if (message) {
            return res.json({ success: true, message: "自定义API接口连通成功！有效握手。", ...(dataFetch.usage ? { usage: dataFetch.usage } : {}) });
          } else {
            return res.json({ success: false, error: `自定义API接口握手成功，但返回的响应格式不符合标准 OpenAI 规范。响应摘要：${upstreamErrorExcerpt(JSON.stringify(dataFetch), [apiKeyValue])}` });
          }
        } else {
          const errorText = await responseFetch.text();
          return res.json({ success: false, error: `接口握手失败 (${responseFetch.status}): ${upstreamErrorExcerpt(errorText, [apiKeyValue])}` });
        }
      }

      // 2. Default Gemini test
      const ai = new GoogleGenAI({
        apiKey: apiKeyValue,
        httpOptions: {
          headers: {
            "User-Agent": "aistudio-build",
          },
        },
      });

      const response = await ai.models.generateContent({
        model: model || "gemini-3.5-flash",
        contents: "Hi, this is a test connection.",
      });

      if (response && response.text) {
        res.json({ success: true, message: "连接成功！您的 Gemini API Key 有效且畅通。", ...(response.usageMetadata ? { usage: response.usageMetadata } : {}) });
      } else {
        res.json({ success: false, error: "未收到回复，请重试。" });
      }
    } catch (error: any) {
      console.error("Test Key API Error:", safeErrorMessage(error, "unknown error"));
      res.json({ success: false, error: safeErrorMessage(error, "连接失败，请确认 API Key 是否正确，或网络是否可以访问。") });
    }
  });

  // API Route: Dynamically fetch models from custom endpoints
  app.post("/api/models", async (req, res) => {
    try {
      const { apiKey, apiEndpoint } = req.body;
      const apiKeyValue = resolveApiKeyWithServerDefault(apiKey, process.env.GEMINI_API_KEY);

      const parseModels = (data: any): string[] | null => {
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

      if (apiEndpoint && apiEndpoint.trim() && apiKeyValue) {
        let baseUrl = apiEndpoint.trim().replace(/\/+$/, "");
        baseUrl = baseUrl.replace(/\/chat\/completions$/, "");
        const modelsUrl = baseUrl.endsWith("/models") ? baseUrl : (baseUrl + "/models");

        const responseFetch = await guardedFetchWithTimeout(modelsUrl, {
          method: "GET",
          headers: {
            "Authorization": `Bearer ${apiKeyValue}`
          }
        }, API_REQUEST_TIMEOUTS.modelList);
        if (responseFetch.ok) {
          const data = await responseFetch.json();
          const parsed = parseModels(data);
          if (parsed && parsed.length > 0) {
            return res.json({ success: true, models: parsed });
          }
        }
      } else if (apiKeyValue) {
        // Dynamically query Gemini models list if we have a key
        const modelsUrl = `https://generativelanguage.googleapis.com/v1beta/models?key=${apiKeyValue}`;
        const responseFetch = await guardedFetchWithTimeout(modelsUrl, undefined, API_REQUEST_TIMEOUTS.modelList);
        if (responseFetch.ok) {
          const data = await responseFetch.json();
          const parsed = parseModels(data);
          if (parsed && parsed.length > 0) {
            return res.json({ success: true, models: parsed });
          }
        }
      }

      res.status(502).json({ success: false, error: "接口没有返回可用的模型列表。" });
    } catch (err: any) {
      res.status(502).json({ success: false, error: safeErrorMessage(err, "模型列表获取失败。") });
    }
  });

  // API Route: MiniMax TTS Proxy to bypass CORS and hide API Key
  app.post("/api/minimax-tts", async (req, res) => {
    try {
      const {
        text,
        apiKey,
        groupId,
        model,
        voiceId,
        speed,
        pitch,
        vol,
      } = req.body;

      const finalApiKey = resolveApiKeyWithServerDefault(apiKey, process.env.MINIMAX_API_KEY);
      const finalGroupId = resolveApiKeyWithServerDefault(groupId, process.env.MINIMAX_GROUP_ID);

      if (!finalApiKey || !finalGroupId) {
        return res.status(400).json({
          error: "未配置 MiniMax API Key 或 Group ID。请在手机“设置” -> “MiniMax 语音”中进行配置。",
        });
      }

      const url = `https://api.minimax.chat/v1/t2a_v2?GroupId=${encodeURIComponent(finalGroupId)}`;
      const headers = {
        "Authorization": `Bearer ${finalApiKey}`,
        "Content-Type": "application/json",
      };

      const body = {
        model: model || "speech-2.8-hd",
        text,
        stream: false,
        voice_setting: {
          voice_id: voiceId || "female-shaonv",
          speed: speed !== undefined ? Number(speed) : 1.0,
          vol: vol !== undefined ? Number(vol) : 1.0,
          pitch: pitch !== undefined ? Number(pitch) : 0,
        },
        audio_setting: {
          sample_rate: 32000,
          bitrate: 128000,
          format: "mp3",
        },
      };

      const responseFetch = await guardedFetchWithTimeout(url, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
      }, API_REQUEST_TIMEOUTS.speechSynthesis);

      if (!responseFetch.ok) {
        const errText = await responseFetch.text();
        return res.status(responseFetch.status).json({
          error: `MiniMax API 接口返回错误 (${responseFetch.status}): ${upstreamErrorExcerpt(errText, [finalApiKey])}`,
        });
      }

      const data = await responseFetch.json();
      if (!data || !data.data || !data.data.audio) {
        const errMsg = data?.base_resp?.status_msg || "未收到有效的语音合成数据";
        return res.status(400).json({
          error: `MiniMax 合成失败: ${upstreamErrorExcerpt(String(errMsg), [finalApiKey])}`,
        });
      }

      const audioHexOrBase64 = data.data.audio;
      let audioBuffer: Buffer;
      const isHex = /^[0-9a-fA-F]+$/.test(audioHexOrBase64);
      if (isHex) {
        audioBuffer = Buffer.from(audioHexOrBase64, "hex");
      } else {
        audioBuffer = Buffer.from(audioHexOrBase64, "base64");
      }

      res.setHeader("Content-Type", "audio/mpeg");
      res.setHeader("Cache-Control", "public, max-age=31536000");
      return res.send(audioBuffer);
    } catch (error: any) {
      console.error("MiniMax TTS Proxy Error:", safeErrorMessage(error, "unknown error"));
      return res.status(500).json({ error: safeErrorMessage(error, "MiniMax 语音代理服务异常") });
    }
  });

  // API Route: Mossland TTS proxy. The provider blocks browser CORS preflights.
  app.post("/api/mossland-tts", async (req, res) => {
    try {
      const result = await synthesizeMosslandSpeech(req.body);
      res.setHeader("Content-Type", result.contentType);
      res.setHeader("Cache-Control", "no-store");
      return res.send(Buffer.from(result.audio));
    } catch (error) {
      const status = error instanceof MosslandTtsError ? error.status : 500;
      const message = safeErrorMessage(error, "Mossland 语音代理服务异常");
      return res.status(status).json({ error: message });
    }
  });

  // API Route: ElevenLabs TTS proxy. The browser sends provider settings here;
  // the upstream API key is never added to the page URL or audio cache key.
  app.post("/api/elevenlabs-tts", async (req, res) => {
    try {
      const result = await synthesizeElevenLabsSpeech(req.body);
      res.setHeader("Content-Type", result.contentType);
      res.setHeader("Cache-Control", "no-store");
      return res.send(Buffer.from(result.audio));
    } catch (error) {
      const status = error instanceof ElevenLabsTtsError ? error.status : 500;
      const message = safeErrorMessage(error, "ElevenLabs 语音代理服务异常");
      return res.status(status).json({ error: message });
    }
  });

  // Vite dev or production static file serving
  if (process.env.NODE_ENV !== "production") {
    const vite = await createViteServer({
      root: process.cwd(),
      configFile: false,
      plugins: [react(), tailwindcss()],
      optimizeDeps: {
        noDiscovery: true,
        include: ["react", "react-dom", "react-dom/client", "framer-motion", "lucide-react", "lz-string"],
      },
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), "dist");
    app.use(express.static(distPath));
    app.get("*", (req, res) => {
      res.sendFile(path.join(distPath, "index.html"));
    });
  }

  const server = app.listen(PORT, "0.0.0.0", () => {
    console.log(`[小手机] Server running on http://0.0.0.0:${PORT}`);
  });
  const shutdown = (signal: string) => {
    console.log(`[小手机] ${signal} received; closing server gracefully.`);
    server.close((error) => {
      if (error) {
        console.error("[小手机] Graceful shutdown failed:", error);
        process.exitCode = 1;
      }
    });
  };
  process.once("SIGTERM", () => shutdown("SIGTERM"));
  process.once("SIGINT", () => shutdown("SIGINT"));
}

startServer();
