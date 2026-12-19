import assert from "node:assert/strict";
import { runBackgroundProactivePass, runProactiveCatchupPass } from "../src/features/chat/services/proactiveChatPassService";

const now = Date.parse("2026-08-20T12:00:00");
const relation = {
  id: "r1", characterId: "c1", userIdentityId: "identity-1", conversationId: "r1-c1",
  enableProactiveChat: true, scheduledProactiveTime: now - 1_000,
} as any;
const character = { id: "c1", name: "范千", enableProactiveChat: true, isGroupChat: false } as any;
const updates: Array<{ id: string; patch: Record<string, unknown> }> = [];
const triggers: Array<{ id: string; backdate?: number }> = [];
const base = {
  relationships: [relation],
  characters: [character],
  messages: [],
  settingsName: "用户",
  isOfflineStoryActiveFor: () => false,
  processedCatchups: new Set<string>(),
  scheduleNextProactiveMessage: () => now + 60_000,
  updateRelationshipSession: (id: string, patch: Record<string, unknown>) => updates.push({ id, patch }),
  triggerProactiveFor: (id: string, _prompt?: string, backdate?: number) => { triggers.push({ id, backdate }); },
  checkAndTriggerCharacterMoments: () => undefined,
  now: () => now,
  random: () => 0,
};
runProactiveCatchupPass(base);
assert.equal(triggers.length, 1);
assert.equal(triggers[0].backdate, relation.scheduledProactiveTime);
assert.equal(base.processedCatchups.has("r1"), true);
updates.length = 0;
triggers.length = 0;
await runBackgroundProactivePass({ ...base, processedCatchups: new Set() });
assert.equal(triggers.length, 1, "due durable schedule triggers before random policy");
assert.equal(updates.length, 1);
assert.equal(updates[0].patch.lastActiveTime, now);
// --- Daily cap / concurrency gate across all four routes ---
const todayKey = "2026-08-20";
const yesterdayKey = "2026-08-19";
function harness(relations: any[], extra: Record<string, unknown> = {}) {
  const localUpdates: Array<{ id: string; patch: Record<string, unknown> }> = [];
  const localTriggers: Array<{ id: string; prompt?: string }> = [];
  const deps = {
    relationships: relations,
    characters: relations.map((record) => ({ id: record.characterId, name: record.characterId, enableProactiveChat: true, isGroupChat: false })),
    messages: [] as any[],
    settingsName: "用户",
    isOfflineStoryActiveFor: () => false,
    processedCatchups: new Set<string>(),
    scheduleNextProactiveMessage: () => now + 60_000,
    updateRelationshipSession: (id: string, patch: Record<string, unknown>) => localUpdates.push({ id, patch }),
    triggerProactiveFor: (id: string, prompt?: string) => { localTriggers.push({ id, prompt }); },
    checkAndTriggerCharacterMoments: () => undefined,
    now: () => now,
    random: () => 0,
    ...extra,
  } as any;
  return { deps, updates: localUpdates, triggers: localTriggers };
}
const dueRelation = (id: string, extra: Record<string, unknown> = {}) => ({
  id, characterId: `c-${id}`, userIdentityId: "identity-1", conversationId: `direct:${id}`,
  scheduledProactiveTime: now - 1_000, ...extra,
});

// Due schedule at the daily cap: no trigger and no reschedule (retries later).
{
  const { deps, updates: u, triggers: t } = harness([dueRelation("r1", { proactiveMessageDayKey: todayKey, proactiveMessageCount: 3 })]);
  await runBackgroundProactivePass(deps);
  assert.equal(t.length, 0, "daily cap blocks due schedule");
  assert.equal(u.length, 0, "blocked route does not reschedule or pre-deduct");
}
// Cross-day reset: yesterday's full count triggers and restarts at 1, with
// reschedule + count + lastProactiveMessageAt in the same patch.
{
  const { deps, updates: u, triggers: t } = harness([dueRelation("r1", { proactiveMessageDayKey: yesterdayKey, proactiveMessageCount: 3 })]);
  await runBackgroundProactivePass(deps);
  assert.equal(t.length, 1, "cross-day count resets");
  assert.equal(u.length, 1);
  assert.equal(u[0].patch.proactiveMessageCount, 1);
  assert.equal(u[0].patch.proactiveMessageDayKey, todayKey);
  assert.equal(u[0].patch.lastProactiveMessageAt, now);
  assert.equal(u[0].patch.scheduledProactiveTime, now + 60_000, "count pre-deducted in the reschedule patch");
}
// 0 = unlimited.
{
  const { deps, triggers: t } = harness(
    [dueRelation("r1", { proactiveMessageDayKey: todayKey, proactiveMessageCount: 99 })],
    { proactiveMessageDailyLimit: 0 },
  );
  await runBackgroundProactivePass(deps);
  assert.equal(t.length, 1, "daily limit 0 means unlimited");
}
// Concurrency: three due relations, cap 2 -> two trigger, third untouched;
// with the in-flight set already full nothing triggers, and the untouched
// schedule fires on the next pass once capacity frees up.
{
  const relations = [dueRelation("r1"), dueRelation("r2"), dueRelation("r3")];
  const first = harness(relations, { proactiveMessageMaxConcurrent: 2 });
  await runBackgroundProactivePass(first.deps);
  assert.deepEqual(first.triggers.map((entry) => entry.id), ["r1", "r2"], "concurrency cap admits at most 2 per pass");
  assert.deepEqual(first.updates.map((entry) => entry.id), ["r1", "r2"], "skipped relation is not rescheduled");
  const full = harness(relations, { getProactiveMessageInFlightCount: () => 2 });
  await runBackgroundProactivePass(full.deps);
  assert.equal(full.triggers.length, 0, "full in-flight set blocks the whole pass");
  assert.equal(full.updates.length, 0);
  const retry = harness([relations[2]], { getProactiveMessageInFlightCount: () => 0 });
  await runBackgroundProactivePass(retry.deps);
  assert.equal(retry.triggers.length, 1, "skipped relation retries next pass");
}
// Catchup route respects the daily cap without touching the schedule.
{
  const { deps, updates: u, triggers: t } = harness([dueRelation("r1", { proactiveMessageDayKey: todayKey, proactiveMessageCount: 3 })]);
  runProactiveCatchupPass(deps);
  assert.equal(t.length, 0, "daily cap blocks catchup");
  assert.equal(u.length, 0);
}
// Agreed follow-up: counts toward the day but bypasses the cap; still
// concurrency-gated.
{
  const agreedMessage = { id: "m1", relationId: "r1", sender: "character", content: "我半小时后联系你", timestamp: now - 31 * 60_000 };
  const capped = dueRelation("r1", {
    scheduledProactiveTime: now + 3_600_000,
    proactiveMessageDayKey: todayKey, proactiveMessageCount: 3,
  });
  const allowed = harness([capped], { messages: [agreedMessage] });
  await runBackgroundProactivePass(allowed.deps);
  assert.equal(allowed.triggers.length, 1, "agreed follow-up bypasses the daily cap");
  assert.match(allowed.triggers[0].prompt || "", /previously agreed/);
  assert.equal(allowed.updates[0].patch.proactiveMessageCount, 4, "agreed follow-up still counts toward the day");
  const busy = harness([capped], { messages: [agreedMessage], getProactiveMessageInFlightCount: () => 2 });
  await runBackgroundProactivePass(busy.deps);
  assert.equal(busy.triggers.length, 0, "agreed follow-up still respects concurrency");
  assert.equal(busy.updates.length, 0);
}
// Random route respects the daily cap.
{
  const idle = dueRelation("r1", {
    scheduledProactiveTime: undefined, lastActiveTime: now - 3 * 60 * 60_000,
    proactiveMessageDayKey: todayKey, proactiveMessageCount: 3,
  });
  const { deps, updates: u, triggers: t } = harness([idle]);
  await runBackgroundProactivePass(deps);
  assert.equal(t.length, 0, "daily cap blocks random proactive");
  assert.equal(u.length, 0);
}
console.log("PASS proactive chat catch-up and recurring policy stay in a testable service boundary");
