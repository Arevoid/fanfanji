import assert from "node:assert/strict";
import { buildMemoryExtractionSourceEnvelope } from "../src/domain/memory/memoryExtractionSourceEnvelope";
import {
  parseKnowledgeExtractionOutputWithV2,
  parseOrRepairKnowledgeExtractionOutput,
} from "../src/features/characterKnowledge/services/knowledgeExtractionProtocol";
import { MemoryService } from "../src/domain/memory/MemoryService";
import { apiExtractMemoriesWithModelFallback } from "../src/utils/apiHelper";
import type { Character, Message } from "../src/types";

const character: Character = { id: "character-runtime", name: "角色", avatar: "", personality: "", backstory: "" };
const userMessage: Message = {
  id: "message-user",
  characterId: character.id,
  relationId: "relation-runtime",
  conversationId: "conversation-runtime",
  sender: "user",
  authorIdentityId: "identity-runtime",
  content: "我计划周末喝咖啡。",
  timestamp: 100,
};
const characterMessage: Message = {
  id: "message-character",
  characterId: character.id,
  relationId: "relation-runtime",
  conversationId: "conversation-runtime",
  sender: "character",
  senderId: character.id,
  content: "我会记住这件事。",
  timestamp: 200,
};
const envelope = buildMemoryExtractionSourceEnvelope({
  characterId: character.id,
  relationId: "relation-runtime",
  userIdentityId: "identity-runtime",
  conversationId: "conversation-runtime",
  recentMessages: [userMessage, characterMessage],
  parentActionId: "chat-action",
  extractionActionId: "extraction-action",
});

assert.deepEqual(envelope.allowedSourceMessageIds, ["message-user", "message-character"]);
assert.equal(envelope.messageSources[0]?.actorId, "identity-runtime");
assert.equal(envelope.messageSources[1]?.actorId, character.id);
assert.equal(JSON.stringify(envelope).includes(userMessage.content), false, "source envelope never carries message bodies");
assert.equal(envelope.parentActionId, "chat-action");
assert.equal(envelope.extractionActionId, "extraction-action");

// Slim plan-lifecycle signal parsing keeps the source-hint contract: raw
// hints can be preserved for runtime resolution, while the validated parse
// drops out-of-batch refs.
const planSignal = {
  schemaVersion: 2,
  kind: "plan",
  planLifecycle: "cancelled",
  statement: "用户计划周末喝咖啡。",
  temporalStatus: "future",
  sourceMessageIds: ["foreign-message"],
  evidenceQuote: "我计划周末喝咖啡。",
};
const preserved = parseKnowledgeExtractionOutputWithV2(
  JSON.stringify(planSignal),
  new Set(["message-user"]),
  { preserveUnvalidatedSourceHints: true },
);
assert.equal(preserved.structuredCandidatesV2[0]?.sourceMessageIds[0], "foreign-message");
assert.equal(preserved.structuredCandidatesV2[0]?.planLifecycle, "cancelled");
const validated = parseKnowledgeExtractionOutputWithV2(
  JSON.stringify(planSignal),
  new Set(["message-user"]),
);
assert.equal(validated.structuredCandidatesV2.length, 0, "validated signal parse retains its source check");
assert.equal(validated.v2MetadataPresent, true, "attempted signal is still reported");

// A non-plan v2 classification from an older producer is ignored, not
// forwarded: only the plan-lifecycle signal survives.
const legacyClassification = parseKnowledgeExtractionOutputWithV2(
  JSON.stringify({ ...planSignal, kind: "event", sourceMessageIds: ["message-user"] }),
  new Set(["message-user"]),
);
assert.equal(legacyClassification.structuredCandidatesV2.length, 0);
assert.equal(legacyClassification.v2MetadataPresent, true);

let repairCalls = 0;
const repaired = await parseOrRepairKnowledgeExtractionOutput({
  rawText: JSON.stringify(planSignal),
  allowedMessageIds: new Set(["message-user"]),
  originalPrompt: "same batch",
  preserveUnvalidatedSourceHints: true,
  repair: async () => {
    repairCalls += 1;
    return "";
  },
});
assert.equal(repairCalls, 0, "runtime hint preservation does not add a repair request");
assert.equal(repaired.structuredCandidatesV2[0]?.sourceMessageIds[0], "foreign-message");

const extractionContext = {
  character,
  characterId: character.id,
  relationId: "relation-runtime",
  userIdentityId: "identity-runtime",
  conversationId: "conversation-runtime",
  recentMessages: [userMessage, characterMessage],
  existingMemories: [],
  scenario: "chat" as const,
  parentActionId: "chat-action",
  extractionActionId: "extraction-action",
  apiKey: "synthetic-key",
  model: "model-a",
  createId: () => "memory-runtime",
  currentTime: () => 300,
  formatContent: (items: readonly string[]) => items.join(";"),
};
const extracted = await MemoryService.extractMemories(extractionContext, async () => ({ items: [] }));
assert.deepEqual(extracted.sourceEnvelope?.allowedSourceMessageIds, envelope.allowedSourceMessageIds);
assert.equal(extracted.sourceEnvelope?.parentActionId, "chat-action");
assert.equal(extracted.sourceEnvelope?.extractionActionId, "extraction-action");

let providerCalls = 0;
const fallbackHistories: string[][] = [];
const fallback = await apiExtractMemoriesWithModelFallback({
  history: [
    { id: "message-user", role: "user", text: userMessage.content },
    { id: "message-character", role: "model", text: characterMessage.content },
  ],
  characterName: character.name,
  apiKey: "synthetic-key",
  model: "model-a",
  enableV2Shadow: true,
}, "model-b", async (params) => {
  providerCalls += 1;
  fallbackHistories.push(params.history.map((item) => item.id));
  return providerCalls === 1
    ? { text: "", items: [], error: "primary unavailable" }
    : { text: JSON.stringify(planSignal), items: [], candidates: [], v2MetadataPresent: true };
});
assert.equal(providerCalls, 2, "model fallback remains the existing second provider attempt");
assert.deepEqual(fallbackHistories[0], fallbackHistories[1], "repair/fallback keeps one canonical source universe");
assert.equal(fallback.error, undefined, "a v2-signal-only response still counts as a successful extraction");

console.log("PASS runtime-owned extraction source envelope, slim plan-signal provenance, and legacy fail-open compatibility");
