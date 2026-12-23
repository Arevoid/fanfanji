import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { indexedDB } from "fake-indexeddb";
import type { ConversationSummaryRecord, KnowledgeClaim } from "../src/domain/characterKnowledge/characterKnowledgeTypes";
import { deriveMemoryLayer, memoryTagRecallWeight } from "../src/domain/characterKnowledge/memoryLayerPolicy";
import { pruneConversationSummaries, pruneKnowledgeClaims, MEMORY_ACTIVE_CLAIMS_PER_CHARACTER_LIMIT } from "../src/domain/characterKnowledge/knowledgeRetentionPolicy";
import { normalizeKnowledgeClaim } from "../src/domain/characterKnowledge/knowledgeWritePolicy";
import { isForgottenKnowledge, makeForgottenKnowledgeRecord } from "../src/domain/memory/characterContinuity";
import { selectMemoryItemsWithinBudget, MAX_MEMORY_RECALL_CHARACTERS, MAX_MEMORY_RECALL_TOKENS } from "../src/domain/memory/memoryRecallPolicy";
import { retrieveTruthForPrivatePrompt, formatTruthRetrievalForPrompt } from "../src/features/characterKnowledge/services/truthRetrievalService";
import { pruneMemoryExtractionTasks } from "../src/features/characterKnowledge/services/memoryExtractionTaskService";
import { filterLegacyMemorySnapshot, filterMemoryReviewHistory } from "../src/features/characterKnowledge/services/memoryDeletionCascade";
import { clearCompressedMemoryFromCharacters, clearCompressedMemoryFromRelationships, clearStoredCompressedMemory } from "../src/features/characterKnowledge/services/compressedMemoryCleanupService";
import { buildTruthVectorRecords } from "../src/features/characterKnowledge/services/truthVectorIndexService";
import { getUserDataManifestKeys, deleteSelectedUserAppData } from "../src/features/settings/userDataDeletion";
import { CANONICAL_MEMORY_STORAGE_KEYS } from "../src/core/storage/memoryContentKeys";
import { readingAssetDb } from "../src/core/storage/readingAssetDb";
import { saveTruthVectorIndexRecords, loadTruthVectorIndexRecords } from "../src/core/storage/truthVectorIndexDb";
import { readMemorySystem } from "../src/core/storage/repositories/memorySystemRepository";

const values = new Map<string, string>();
Object.defineProperty(globalThis, "window", { configurable: true, value: {
  localStorage: {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
  },
  dispatchEvent: () => true,
} });
Object.assign(globalThis, { indexedDB });

const scope = { characterId: "a", relationId: "r", userIdentityId: "u", conversationId: "c" };
const now = 1_800_000_000_000;
const DAY = 86_400_000;
const claim = (id: string, statement: string, extra: Partial<KnowledgeClaim> = {}): KnowledgeClaim => ({
  ...scope, id, statement, kind: "fact", subject: "user", temporalStatus: "present",
  truthStatus: "asserted", confidence: .9, userConfirmed: false, recordedAt: now - DAY,
  status: "active", visibility: "relation_private", schemaVersion: 1,
  source: { kind: "user_message", authorship: "user", producer: "fixture", evidenceKey: id, messageIds: [id] },
  ...extra,
});

// --- Recall hard budget: every caller input is clamped. ---
const many = Array.from({ length: 400 }, (_, i) => claim(`c-${i}`, `天文馆的经历${i}：${"一起看星星。".repeat(30)}`));
const clamped = retrieveTruthForPrivatePrompt({
  scope, queryText: "天文馆", claims: many, summaries: [], corrections: [],
  limit: 9999, maxCharacters: 999_999, maxTokens: 999_999, unboundedMemory: true, now,
});
assert.equal(clamped.orderedClaims?.length, 300, "limit clamped to 300");
assert.equal(clamped.promptCharacterLimit, MAX_MEMORY_RECALL_CHARACTERS);
assert.equal(clamped.promptTokenLimit, MAX_MEMORY_RECALL_TOKENS);
const formatted = formatTruthRetrievalForPrompt(clamped, { maxCharacters: 999_999, maxTokens: 999_999 });
assert.ok(formatted.length <= MAX_MEMORY_RECALL_CHARACTERS, "format clamps characters");
assert.ok(new TextEncoder().encode(formatted).length <= MAX_MEMORY_RECALL_TOKENS, "format clamps byte-tokens");

// Legacy MemoryItem: an oversized first record becomes an excerpt, not a pass.
const legacy = selectMemoryItemsWithinBudget(
  [{ id: "big", characterId: "a", content: "长".repeat(5000), timestamp: 1 },
   { id: "small", characterId: "a", content: "短", timestamp: 2 }],
  { maxItems: 5, maxCharacters: 1000 });
assert.equal(legacy.length, 1);
assert.ok(legacy[0].content.length <= 1000 && legacy[0].content.endsWith("…"), "oversized first item excerpted within budget");

// --- Layer derivation from existing fields (old data has no layer). ---
assert.equal(deriveMemoryLayer(claim("l1", "x", { kind: "preference" })), "profile");
assert.equal(deriveMemoryLayer(claim("l2", "x", { kind: "plan", temporalStatus: "future" })), "event");
assert.equal(deriveMemoryLayer(claim("l3", "x", { temporalStatus: "past", occurredAt: 1 })), "episodic");
assert.equal(deriveMemoryLayer(claim("l4", "x", { kind: "belief" })), "session");
assert.equal(deriveMemoryLayer(claim("l5", "x", { temporalStatus: "timeless" })), "profile");
assert.equal(deriveMemoryLayer(claim("l6", "x")), "fact");
assert.equal(deriveMemoryLayer(claim("l7", "x", { archivedAt: 1 })), "archive");
assert.equal(deriveMemoryLayer(claim("l8", "x", { layer: "session" })), "session", "explicit layer wins");

// Tags survive normalization; location/emotion derive only from recorded evidence.
const tagged = normalizeKnowledgeClaim({ ...claim("t1", "在天文馆很开心"),
  layer: "episodic", emotionImpact: .9, mainEmotion: "开心", location: "天文馆" });
assert.deepEqual([tagged?.layer, tagged?.emotionImpact, tagged?.mainEmotion, tagged?.location],
  ["episodic", .9, "开心", "天文馆"]);
const derived = normalizeKnowledgeClaim({ ...claim("t2", "约定见面", { kind: "plan", temporalStatus: "future" }),
  event: { activity: "见面", state: "confirmed", place: "图书馆" },
  source: { kind: "user_message", authorship: "user", producer: "fixture", evidenceKey: "t2", messageIds: ["t2"],
    evidenceQuote: "我真的很难过很难过", experience: { kind: "strong_emotion", reflection: "听到这句话时心里被明显触动了", quote: "我真的很难过很难过", significance: .9, reason: "这是显著的情绪触动，值得长期保留下来" } } });
assert.equal(derived?.location, "图书馆");
assert.equal(derived?.emotionImpact, .9);
assert.equal(normalizeKnowledgeClaim(claim("t3", "旧数据没有新字段"))?.layer, undefined, "old records stay valid without tags");
assert.ok(memoryTagRecallWeight({ emotionImpact: 1, location: "天文馆" }, "去天文馆") > memoryTagRecallWeight({}, "去天文馆"));

// Tag-weighted recall: location match alone makes a record relevant and first.
const plain = claim("plain", "那天一起看了星星，聊了很久");
const placed = claim("placed", "那天一起看了星星，聊了很久", { location: "天文馆", emotionImpact: .95, mainEmotion: "开心" });
const ranked = retrieveTruthForPrivatePrompt({ scope, queryText: "天文馆", claims: [plain, placed], summaries: [], corrections: [], now });
assert.deepEqual(ranked.orderedClaims?.map((row) => row.id), ["placed"], "location tag recalls and outranks untagged twin");

// --- Retention: dead records physically removed after 90 days. ---
const dead = pruneKnowledgeClaims([
  claim("dead-old", "x", { status: "retracted", truthStatus: "retracted", recordedAt: now - 91 * DAY, retiredAt: now - 91 * DAY }),
  claim("dead-recent", "x", { status: "retracted", truthStatus: "retracted", recordedAt: now - DAY }),
  claim("superseded-old", "x", { supersededById: "new", validTo: now - 91 * DAY, retiredAt: now - 91 * DAY }),
  claim("skipped-old", "x", { admissionStatus: "skipped", recordedAt: now - 91 * DAY, retiredAt: now - 91 * DAY }),
  claim("core-dead-old", "x", { status: "retracted", truthStatus: "retracted", coreMemory: true, recordedAt: now - 365 * DAY, retiredAt: now - 365 * DAY }),
  claim("alive", "x"),
], now);
assert.deepEqual(dead.map((row) => row.id).sort(), ["alive", "core-dead-old", "dead-recent"]);
assert.ok(dead.find((row) => row.id === "dead-recent")?.retiredAt !== undefined, "newly dead records are stamped, not instantly deleted");

// Soft cap: evict lowest-importance oldest episodic/session; fact/profile/core protected.
const episodic = Array.from({ length: MEMORY_ACTIVE_CLAIMS_PER_CHARACTER_LIMIT + 10 }, (_, i) =>
  claim(`ep-${i}`, `经历${i}`, { temporalStatus: "past", occurredAt: now - DAY, importance: 2, recordedAt: now - 10_000 + i }));
const protectedRows = [
  ...Array.from({ length: 5 }, (_, i) => claim(`fact-${i}`, `事实${i}`, { importance: 1, recordedAt: 1 })),
  ...Array.from({ length: 5 }, (_, i) => claim(`pref-${i}`, `偏好${i}`, { kind: "preference", importance: 1, recordedAt: 1 })),
  claim("core-ep", "核心经历", { temporalStatus: "past", occurredAt: 1, coreMemory: true, importance: 1, recordedAt: 1 }),
];
const capped = pruneKnowledgeClaims([...episodic, ...protectedRows], now);
assert.equal(capped.length, MEMORY_ACTIVE_CLAIMS_PER_CHARACTER_LIMIT, "active claims capped per character");
for (const row of protectedRows) assert.ok(capped.some((item) => item.id === row.id), `${row.id} never evicted`);
assert.ok(!capped.some((item) => item.id === "ep-0"), "oldest low-importance episodic evicted first");
assert.ok(capped.some((item) => item.id === `ep-${MEMORY_ACTIVE_CLAIMS_PER_CHARACTER_LIMIT + 9}`), "newest episodic kept");

const summary = (id: string, status: ConversationSummaryRecord["status"], generatedAt: number): ConversationSummaryRecord => ({
  ...scope, id, summary: id, sourceMessageIds: [], sourceClaimIds: [], generatedAt,
  generator: "fixture", projectionVersion: 1, status, schemaVersion: 1,
});
assert.deepEqual(pruneConversationSummaries([
  summary("stale-old", "stale", now - 91 * DAY), summary("stale-recent", "stale", now - DAY),
  summary("active-old", "active", now - 365 * DAY),
], now).map((row) => row.id), ["stale-recent", "active-old"]);

// Extraction tasks: only the newest 200 completed receipts remain.
const tasks = Array.from({ length: 250 }, (_, i) => ({
  id: `task-${i}`, owner: "o", scope, revisions: {}, status: "completed" as const, updatedAt: i, attempts: 1,
}));
const prunedTasks = pruneMemoryExtractionTasks([...tasks,
  { id: "running", owner: "o", scope, revisions: {}, status: "running" as const, updatedAt: 0, attempts: 1 }]);
assert.equal(prunedTasks.filter((task) => task.status === "completed").length, 200);
assert.ok(prunedTasks.some((task) => task.id === "running"));
assert.ok(!prunedTasks.some((task) => task.id === "task-0"));

// --- Forgotten tombstone: hashes only, legacy plaintext still readable. ---
const secret = claim("secret", "用户养了一只叫团团的猫", { semantics: { key: "pet.name", value: "团团", update: "assertion" } });
const tombstone = makeForgottenKnowledgeRecord({
  scope, claimId: secret.id, statement: secret.statement,
  semanticKey: "pet.name", semanticValue: "团团", sourceIds: ["m1"], forgottenAt: now,
});
assert.ok(!JSON.stringify(tombstone).includes("团团"), "tombstone stores no plaintext");
assert.equal(isForgottenKnowledge(secret, [tombstone]), true);
assert.equal(isForgottenKnowledge({ ...secret, id: "copy", statement: "用户的宠物名是团团" }, [tombstone]), true,
  "semantic hash blocks paraphrased re-extraction");
assert.equal(isForgottenKnowledge(claim("other", "用户喜欢咖啡"), [tombstone]), false);
assert.equal(isForgottenKnowledge(secret, [{ scope, statement: secret.statement, sourceIds: [] }]), true,
  "legacy plaintext tombstone still matches");

// --- Review history / legacy snapshot filtering. ---
const review = filterMemoryReviewHistory(
  [{ id: "a1", before: secret, after: secret, at: 1 }, { id: "a2", before: claim("keep", "保留"), after: claim("keep", "保留"), at: 2 }],
  (row) => row.id === "secret");
assert.deepEqual(review.map((row) => row.id), ["a2"]);
const snapshot = filterLegacyMemorySnapshot({
  version: 1,
  characters: [{ id: "a", compressedMemory: "用户养了一只叫团团的猫" }, { id: "b", compressedMemory: "无关" }],
  relationships: [{ id: "r", characterId: "a", compressedMemory: "摘要" }],
  memories: [{ id: "m1", characterId: "a", relationId: "r", content: secret.statement },
    { id: "m2", characterId: "b", relationId: "r2", content: "保留" }],
  claims: [secret, claim("keep", "保留")],
}, { claimIds: new Set(["secret"]), statements: [secret.statement] });
assert.equal(snapshot.characters?.[0].compressedMemory, undefined, "snapshot compressedMemory scrubbed");
assert.equal(snapshot.characters?.[1].compressedMemory, "无关");
assert.deepEqual(snapshot.memories?.map((row) => row.id), ["m2"]);
assert.deepEqual(snapshot.claims?.map((row) => row.id), ["keep"]);

// --- compressedMemory clearing (pure + stored). ---
const relations = [{ id: "r", characterId: "a", userIdentityId: "u", conversationId: "c", relationship: "friend",
  compressedMemory: "旧摘要", createdAt: 1, updatedAt: 1 }] as never[];
assert.equal(clearCompressedMemoryFromRelationships(relations as never, new Set(["r"]))[0].compressedMemory, undefined);
assert.equal(clearCompressedMemoryFromCharacters(
  [{ id: "a", compressedMemory: "旧摘要" }] as never, new Set(["a"]))[0].compressedMemory, undefined);
values.set("phone_character_relationships", JSON.stringify(relations));
clearStoredCompressedMemory(["r"], []);
assert.ok(!values.get("phone_character_relationships")?.includes("旧摘要"), "stored compressedMemory cleared");

// Truth vectors carry no plaintext.
assert.ok(buildTruthVectorRecords([secret], []).every((record) => record.text === ""));

// --- App deletion manifests cover the canonical memory layer. ---
for (const appId of ["memory", "chat", "characters", "offline"] as const) {
  const keys = getUserDataManifestKeys(appId);
  for (const key of CANONICAL_MEMORY_STORAGE_KEYS) {
    assert.ok(keys.includes(key), `${appId} manifest includes ${key}`);
  }
}
values.set("phone_character_knowledge_claims", JSON.stringify([secret]));
values.set("phone_conversation_summaries", JSON.stringify([summary("s1", "active", now)]));
values.set("phone_character_memory_continuity_v1", JSON.stringify({ version: 1, revision: 1, impressions: [], life: [], tasks: [], forgotten: [] }));
values.set("phone_memory_review_actions_v1", JSON.stringify([{ id: "a1", before: secret, after: secret, at: 1 }]));
values.set("phone_memory_continuity_legacy_snapshot_v1", JSON.stringify({ version: 1, claims: [secret], memories: [] }));
await readingAssetDb.saveMetadataValue("memory-semantic-index.v1:[\"a\",\"r\"]", { entries: [{ claimId: "secret" }] });
await saveTruthVectorIndexRecords(buildTruthVectorRecords([secret], []));
assert.equal((await loadTruthVectorIndexRecords()).length, 1);
await deleteSelectedUserAppData(["memory"]);
for (const key of ["phone_character_knowledge_claims", "phone_conversation_summaries",
  "phone_character_memory_continuity_v1", "phone_memory_review_actions_v1",
  "phone_memory_continuity_legacy_snapshot_v1"]) {
  assert.equal(values.get(key), undefined, `deleting memory book removes ${key}`);
}
assert.equal(await readingAssetDb.loadMetadataValue("memory-semantic-index.v1:[\"a\",\"r\"]"), null,
  "semantic index metadata cleared");
assert.deepEqual(await loadTruthVectorIndexRecords(), [], "truth vectors cleared");

// --- Automatic organization is opt-in by default. ---
assert.equal(readMemorySystem().value.choice, "pending", "memory organization requires consent");
assert.match(readFileSync("src/App.tsx", "utf8"), /autoExtract: false/, "new installs default auto-extract off");

console.log("PASS memory batch8: hard recall budget, layered tags, retention caps, deletion cascade, hashed tombstones");
