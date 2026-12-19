import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  buildKnowledgeExtractionPrompt,
  getRuntimeExtractionLineage,
  hydrateRuntimeExtractionLineage,
  parseKnowledgeExtractionOutputWithV2,
} from "../src/features/characterKnowledge/services/knowledgeExtractionProtocol";
import { MemoryService } from "../src/domain/memory/MemoryService";

const scope = {
  characterId: "transport-character",
  relationId: "transport-relation",
  userIdentityId: "transport-user",
  conversationId: "transport-conversation",
};

const raw = JSON.stringify([
  {
    statement: "用户喜欢咖啡。",
    kind: "fact",
    subject: "user",
    temporalStatus: "present",
    sourceMessageIds: ["m1"],
    evidenceQuote: "喜欢咖啡",
  },
  {
    statement: "用户计划周末阅读。",
    kind: "plan",
    subject: "user",
    temporalStatus: "future",
    sourceMessageIds: ["m2"],
    evidenceQuote: "周末阅读",
    v2: {
      schemaVersion: 2,
      kind: "plan",
      planLifecycle: "active",
    },
  },
]);

const parsed = parseKnowledgeExtractionOutputWithV2(raw, new Set(["m1", "m2"]));
assert.equal(parsed.candidates.length, 2, "legacy projections are produced");
assert.equal(parsed.structuredCandidatesV2.length, 1, "only the plan candidate carries a lifecycle signal");
assert.equal(parsed.structuredCandidatesV2[0]?.planLifecycle, "active");
assert.equal(parsed.runtimeLineageTransport.legacy.length, 2, "legacy sidecar is bounded and complete");
assert.equal(parsed.runtimeLineageTransport.v2.length, 1, "signal sidecar is bounded and complete");

// Simulate the backend DTO JSON boundary. The sidecar is the only transport
// field; projection objects themselves remain unchanged model-facing shapes.
const legacyDto = JSON.parse(JSON.stringify(parsed.candidates)) as typeof parsed.candidates;
const v2Dto = JSON.parse(JSON.stringify(parsed.structuredCandidatesV2)) as typeof parsed.structuredCandidatesV2;
const transported = JSON.parse(JSON.stringify(parsed.runtimeLineageTransport));
assert.equal(getRuntimeExtractionLineage(legacyDto[1]), undefined, "JSON parse starts without private lineage");
assert.equal(getRuntimeExtractionLineage(v2Dto[0]), undefined, "JSON parse starts without signal private lineage");
hydrateRuntimeExtractionLineage({ legacy: legacyDto, v2: v2Dto }, transported);

// Same raw item shares one token; different raw items differ; stringify/parse
// plus hydration restores both projection sides.
const legacyLineage0 = getRuntimeExtractionLineage(legacyDto[0]);
const legacyLineage1 = getRuntimeExtractionLineage(legacyDto[1]);
const v2Lineage0 = getRuntimeExtractionLineage(v2Dto[0]);
assert.ok(legacyLineage0, "transported legacy lineage is present");
assert.ok(legacyLineage1, "second legacy lineage is present");
assert.equal(legacyLineage1, v2Lineage0, "plan candidate and its signal retain one shared lineage");
assert.notEqual(legacyLineage0, legacyLineage1, "different raw items retain different lineage");
assert.equal((legacyDto[1] as unknown as Record<string, unknown> | undefined)?.runtimeLineage, undefined, "lineage is not added to legacy model shape");
assert.equal((v2Dto[0] as unknown as Record<string, unknown> | undefined)?.runtimeLineage, undefined, "lineage is not added to signal model shape");

// No canonical/storage leakage and no provider/prompt request leakage.
const context = {
  character: { id: scope.characterId, name: "角色", avatar: "", personality: "", backstory: "" },
  ...scope,
  recentMessages: [
    { id: "m1", characterId: scope.characterId, relationId: scope.relationId, conversationId: scope.conversationId, sender: "user" as const, content: "我喜欢咖啡", timestamp: 1 },
    { id: "m2", characterId: scope.characterId, relationId: scope.relationId, conversationId: scope.conversationId, sender: "user" as const, content: "我计划周末阅读", timestamp: 2 },
  ],
  existingMemories: [],
  scenario: "chat" as const,
  apiKey: "synthetic-key",
  model: "test-model",
  createId: () => "memory-id",
  currentTime: () => 1,
  formatContent: (items: readonly string[]) => items.join(";"),
};
const extracted = await MemoryService.extractMemories(context, async () => ({ items: legacyDto, candidates: legacyDto, structuredCandidatesV2: v2Dto }));
const acceptedJson = JSON.stringify(extracted.acceptedClaims);
const memoryJson = JSON.stringify(extracted.extractedMemories);
assert.equal(acceptedJson.includes(legacyLineage1!), false, "lineage is absent from KnowledgeClaim");
assert.equal(memoryJson.includes(legacyLineage1!), false, "lineage is absent from MemoryItem");
assert.equal(JSON.stringify({ summary: extracted.acceptedClaims, projectionJob: extracted.extractedMemories }).includes(legacyLineage1!), false, "lineage is absent from summary/projection payloads");
// The accepted plan claim itself carries the lineage in the WeakMap so the
// cancelled-plan brake can pair it with its signal.
const planClaim = extracted.acceptedClaims.find((claim) => claim.kind === "plan");
assert.ok(planClaim, "plan claim accepted");
assert.equal(getRuntimeExtractionLineage(planClaim), v2Lineage0, "accepted claim inherits payload lineage");
const prompt = buildKnowledgeExtractionPrompt({ characterName: "角色", history: context.recentMessages.map((message) => ({ id: message.id, role: "user" as const, text: message.content })), includePlanLifecycleSignal: true });
assert.equal(prompt.includes("runtimeLineage"), false, "lineage is absent from Prompt");
assert.equal(JSON.stringify({ history: context.recentMessages, message: prompt }).includes(legacyLineage1!), false, "lineage is absent from Provider request material");
const ledgerSource = fs.readFileSync(path.join(process.cwd(), "src/core/monitoring/aiRequestLedger.ts"), "utf8");
assert.equal(ledgerSource.includes("runtimeLineage"), false, "persistent Ledger implementation has no lineage field");
const workerSource = fs.readFileSync(path.join(process.cwd(), "src/cloudflare/worker.ts"), "utf8");
assert.match(workerSource, /structuredCandidatesV2:\s*repaired\.structuredCandidatesV2/u, "Cloudflare extraction DTO preserves plan-lifecycle signals");
assert.match(workerSource, /v2MetadataPresent:\s*repaired\.v2MetadataPresent/u, "Cloudflare extraction DTO preserves signal presence marker");

// Bounded sidecar, no user-visible token export, and architecture isolation
// from canonical/UI/other feature authorities.
assert.ok(parsed.runtimeLineageTransport.legacy.length <= 64 && parsed.runtimeLineageTransport.v2.length <= 64, "transport is per-response bounded");
assert.equal(JSON.stringify({ candidates: legacyDto, structuredCandidatesV2: v2Dto }).includes(legacyLineage1!), false, "user-visible candidate serialization has no token");
const allowedTransportFiles = new Set([
  "src/features/characterKnowledge/services/knowledgeExtractionProtocol.ts",
  "src/utils/apiHelper.ts",
  "src/cloudflare/worker.ts",
]);
const sourceRoot = path.join(process.cwd(), "src");
const walk = (directory: string): string[] => fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
  const full = path.join(directory, entry.name);
  return entry.isDirectory() ? walk(full) : [full];
});
const leakedFiles = walk(sourceRoot)
  .filter((file) => /\.(?:ts|tsx)$/u.test(file))
  .filter((file) => fs.readFileSync(file, "utf8").includes("runtimeLineageTransport"))
  .map((file) => path.relative(process.cwd(), file).replaceAll("\\", "/"))
  .filter((file) => !allowedTransportFiles.has(file));
assert.deepEqual(leakedFiles, [], "transport field remains outside UI/canonical/other feature authorities");

console.log("PASS transient lineage DTO sidecar, JSON hydration, claim pairing, privacy and architecture isolation");
