import assert from "node:assert/strict";
import worker from "../src/cloudflare/worker";

const originalFetch = globalThis.fetch;
const requestBodies: Array<Record<string, unknown>> = [];

// The provider returns one plan candidate carrying the slim lifecycle signal.
const providerContent = JSON.stringify({
  statement: "用户计划周末阅读。",
  kind: "plan",
  subject: "user",
  temporalStatus: "future",
  sourceMessageIds: ["M1"],
  evidenceQuote: "周末阅读",
  v2: { schemaVersion: 2, kind: "plan", planLifecycle: "cancelled" },
});

globalThis.fetch = async (_input, init) => {
  requestBodies.push(JSON.parse(String(init?.body || "{}")) as Record<string, unknown>);
  return new Response(JSON.stringify({ choices: [{ message: { content: providerContent } }] }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
};

const env = { ASSETS: { fetch: async () => new Response("asset") } } as any;
const request = (body: Record<string, unknown>) => new Request("https://fanfanji.test/api/extract-memories", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({
    apiKey: "synthetic-key",
    apiEndpoint: "https://provider.test/v1",
    model: "synthetic-model",
    characterName: "synthetic",
    history: [{ id: "M1", role: "user", text: "synthetic" }],
    ...body,
  }),
});

try {
  const enabledResponse = await worker.fetch(request({ enableV2Shadow: true, sourceReferenceMode: "local" }), env);
  assert.equal(enabledResponse.status, 200);
  const enabledBody = requestBodies[0];
  const enabledMessages = enabledBody.messages as Array<{ content?: string }>;
  const enabledPrompt = enabledMessages.map((message) => message.content || "").join("\n");
  assert.match(enabledPrompt, /planLifecycle/u, "Worker forwards the plan-lifecycle signal request");
  assert.doesNotMatch(
    enabledPrompt,
    /semanticFacet|epistemicStatus|authorityRole|relationshipSignalKind|V2 shadow/u,
    "retired V2 classification fields stay out of the prompt",
  );
  const enabledJson = await enabledResponse.json() as {
    structuredCandidatesV2?: Array<Record<string, unknown>>;
    v2MetadataPresent?: boolean;
  };
  assert.equal(enabledJson.v2MetadataPresent, true);
  assert.equal(enabledJson.structuredCandidatesV2?.length, 1, "slim signal is forwarded to the client");
  assert.deepEqual(
    Object.keys(enabledJson.structuredCandidatesV2![0]!).sort(),
    ["evidenceQuote", "kind", "planLifecycle", "schemaVersion", "sourceMessageIds", "statement", "temporalStatus"],
    "forwarded signal carries only the slim field set",
  );
  assert.equal(enabledJson.structuredCandidatesV2![0]!.planLifecycle, "cancelled");

  const offlineResponse = await worker.fetch(request({ enableV2Shadow: true, scenario: "offline" }), env);
  assert.equal(offlineResponse.status, 200);
  const offlineBody = requestBodies[1];
  const offlineMessages = offlineBody.messages as Array<{ content?: string }>;
  assert.doesNotMatch(
    offlineMessages.map((message) => message.content || "").join("\n"),
    /planLifecycle/u,
    "offline extraction never requests the plan-lifecycle signal",
  );
} finally {
  globalThis.fetch = originalFetch;
}

assert.equal(requestBodies.length, 2);
console.log("Cloudflare Worker plan-lifecycle signal forwarding passed");
