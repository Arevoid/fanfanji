import assert from "node:assert/strict";
import { setOutboundDnsResolverForTests } from "../src/server/outboundUrlGuard";
setOutboundDnsResolverForTests(async () => [{ address: "93.184.216.34", family: 4 }]); // hermetic DNS for fixture hostnames
import worker from "../src/cloudflare/worker";
import { apiFetchModels, apiTranslate } from "../src/utils/apiHelper";
import { callTextProvider } from "../src/server/textProtocolAdapters";

const originalFetch = globalThis.fetch;
const selectedModel = "gemini-custom-through-openai-proxy";

try {
  let providerPayload: any;
  globalThis.fetch = async (_input, init) => {
    providerPayload = JSON.parse(String(init?.body));
    return Response.json({ choices: [{ message: { content: "译文" } }], usage: { prompt_tokens: 11, completion_tokens: 2, total_tokens: 13 } });
  };
  assert.equal(await callTextProvider({ message: "translate", apiKey: "key", model: selectedModel, apiEndpoint: "https://provider.example/v1" }), "译文");
  assert.equal(providerPayload.model, selectedModel, "text helpers must preserve the selected custom-endpoint model");

  globalThis.fetch = async () => Response.json({ choices: [{ message: { content: "" } }] });
  assert.equal(await callTextProvider({
    message: "empty extraction",
    apiKey: "key",
    model: selectedModel,
    apiEndpoint: "https://provider.example/v1",
    allowEmptyText: true,
  }), "", "memory extraction may represent an honest zero-candidate batch as empty text");
  await assert.rejects(
    () => callTextProvider({ message: "empty chat", apiKey: "key", model: selectedModel, apiEndpoint: "https://provider.example/v1" }),
    /没有可用的文本内容/u,
    "ordinary chat must continue rejecting empty provider text",
  );

  let calls = 0;
  globalThis.fetch = async (_input, init) => {
    calls += 1;
    if (calls === 1) return new Response("", { status: 404 });
    providerPayload = JSON.parse(String(init?.body));
    return Response.json({ choices: [{ message: { content: "客户端回退译文" } }] });
  };
  assert.deepEqual(await apiTranslate({ text: "안녕", apiKey: "key", model: selectedModel, apiEndpoint: "https://provider.example/v1" }), { text: "客户端回退译文" });
  assert.equal(providerPayload.model, selectedModel);

  let assetCalls = 0;
  globalThis.fetch = async (_input, init) => {
    providerPayload = JSON.parse(String(init?.body));
    return Response.json({ choices: [{ message: { content: "Worker 译文" } }], usage: { prompt_tokens: 9, completion_tokens: 3, total_tokens: 12 } });
  };
  const translationResponse = await worker.fetch(new Request("https://app.example/api/translate", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text: "안녕", apiKey: "key", model: selectedModel, apiEndpoint: "https://provider.example/v1" }),
  }), { ASSETS: { fetch: async () => { assetCalls += 1; return new Response("asset"); } } });
  assert.equal(translationResponse.status, 200);
  const translationPayload = await translationResponse.json() as any;
  assert.equal(translationPayload.text, "Worker 译文");
  assert.deepEqual(translationPayload.usage, { inputTokens: 9, outputTokens: 3, totalTokens: 12 });
  assert.equal(providerPayload.model, selectedModel);
  assert.equal(assetCalls, 0, "Cloudflare must handle translation instead of sending it to static assets");

  globalThis.fetch = async () => { throw new TypeError("model endpoint unavailable"); };
  await assert.rejects(
    () => apiFetchModels({ apiKey: "key", apiEndpoint: "https://provider.example/v1" }),
    /模型列表 API网络连接失败/,
    "模型列表的底层网络异常应统一转换成用户可读错误",
  );

  console.log("PASS selected-model preservation, Cloudflare translation routing, and honest model-list errors");
} finally {
  globalThis.fetch = originalFetch;
}
