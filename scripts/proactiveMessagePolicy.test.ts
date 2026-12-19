import assert from "node:assert/strict";
import {
  canTriggerProactiveMessage,
  createProactiveMessageTriggerPatch,
  getLocalDayKey,
  getProactiveMessageCountToday,
  resolveProactiveMessageDailyLimit,
  resolveProactiveMessageMaxConcurrent,
} from "../src/features/chat/services/proactiveMessagePolicy";
import { migrateLegacyRelationshipData } from "../src/domain/relationship/relationshipMigration";

const now = Date.parse("2026-08-20T12:00:00");
const today = getLocalDayKey(now);
const yesterday = getLocalDayKey(now - 24 * 60 * 60 * 1000);

// Resolvers: missing/invalid fall back to defaults, 0 daily means unlimited.
assert.equal(resolveProactiveMessageDailyLimit(undefined), 3);
assert.equal(resolveProactiveMessageDailyLimit(null), 3);
assert.equal(resolveProactiveMessageDailyLimit(Number.NaN), 3);
assert.equal(resolveProactiveMessageDailyLimit(-1), 3);
assert.equal(resolveProactiveMessageDailyLimit(0), 0);
assert.equal(resolveProactiveMessageDailyLimit(5), 5);
assert.equal(resolveProactiveMessageMaxConcurrent(undefined), 2);
assert.equal(resolveProactiveMessageMaxConcurrent(0), 2);
assert.equal(resolveProactiveMessageMaxConcurrent(3), 3);

// Cross-day counts reset; same-day counts accumulate.
assert.equal(getProactiveMessageCountToday({ proactiveMessageDayKey: yesterday, proactiveMessageCount: 9 }, now), 0);
assert.equal(getProactiveMessageCountToday({ proactiveMessageDayKey: today, proactiveMessageCount: 2 }, now), 2);
assert.deepEqual(
  createProactiveMessageTriggerPatch({ proactiveMessageDayKey: yesterday, proactiveMessageCount: 9 }, now),
  { proactiveMessageDayKey: today, proactiveMessageCount: 1, lastProactiveMessageAt: now },
  "first trigger of a new day restarts the count at 1",
);
assert.equal(
  createProactiveMessageTriggerPatch({ proactiveMessageDayKey: today, proactiveMessageCount: 2 }, now).proactiveMessageCount,
  3,
);

const gate = (overrides: Partial<Parameters<typeof canTriggerProactiveMessage>[0]> = {}) =>
  canTriggerProactiveMessage({
    relation: { proactiveMessageDayKey: today, proactiveMessageCount: 0 },
    now, dailyLimit: 3, inFlightCount: 0, maxConcurrent: 2, ...overrides,
  });
assert.deepEqual(gate(), { allowed: true });
assert.deepEqual(
  gate({ relation: { proactiveMessageDayKey: today, proactiveMessageCount: 3 } }),
  { allowed: false, reason: "daily_limit" },
  "daily cap blocks once reached",
);
assert.deepEqual(
  gate({ relation: { proactiveMessageDayKey: yesterday, proactiveMessageCount: 3 } }),
  { allowed: true },
  "yesterday's count does not block today",
);
assert.deepEqual(
  gate({ relation: { proactiveMessageDayKey: today, proactiveMessageCount: 99 }, dailyLimit: 0 }),
  { allowed: true },
  "0 daily limit means unlimited",
);
assert.deepEqual(
  gate({ relation: { proactiveMessageDayKey: today, proactiveMessageCount: 3 }, bypassDailyLimit: true }),
  { allowed: true },
  "agreed follow-up bypasses the daily cap",
);
assert.deepEqual(gate({ inFlightCount: 2 }), { allowed: false, reason: "concurrency" });
assert.deepEqual(
  gate({ inFlightCount: 2, bypassDailyLimit: true }),
  { allowed: false, reason: "concurrency" },
  "agreed follow-up still respects the concurrency cap",
);

// Migration merge keeps the newer day and larger count so duplicates cannot
// reset today's cap.
const character = { id: "c1", name: "甲", avatar: "", personality: "", backstory: "" } as any;
const baseRelation = {
  characterId: "c1", userIdentityId: "identity-1", conversationId: "direct:x",
  relationship: "friend" as const, createdAt: 1, updatedAt: 1,
};
const merged = migrateLegacyRelationshipData({
  characters: [character],
  relationships: [
    { ...baseRelation, id: "relation_default_c1", proactiveMessageDayKey: yesterday, proactiveMessageCount: 1, lastProactiveMessageAt: now - 1000 },
    { ...baseRelation, id: "dup", createdAt: 2, proactiveMessageDayKey: today, proactiveMessageCount: 3, lastProactiveMessageAt: now },
  ] as any,
  legacyFriendIds: [], messages: [], memories: [], offlineStories: [], now,
});
assert.equal(merged.relationships.length, 1);
assert.equal(merged.relationships[0].proactiveMessageDayKey, today);
assert.equal(merged.relationships[0].proactiveMessageCount, 3);
assert.equal(merged.relationships[0].lastProactiveMessageAt, now);

console.log("PASS proactive message policy: defaults, daily cap, cross-day reset, concurrency, agreed bypass, migration merge");
