import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  forumRefreshAiCallBudget,
  isForumAutoGenerationEnabled,
} from "../src/domain/forum/forumAutoGeneration";
import { createForumThread } from "../src/domain/forum/forumData";
import {
  commitForumMutation,
  getForumSnapshotForIdentity,
} from "../src/core/storage/repositories/forumRepository";
import {
  scheduleForumUserInteraction,
  scheduleInitialForumReplies,
} from "../src/features/forum/services/forumActivityRuntime";
import {
  generateForumThreads,
  generateThreadActivity,
} from "../src/features/forum/services/forumGenerationService";
import type { UserIdentity, UserSettings } from "../src/types";

const values = new Map<string, string>();
const localStorageStub = {
  get length() { return values.size; },
  getItem: (key: string) => values.get(key) ?? null,
  key: (index: number) => [...values.keys()][index] ?? null,
  removeItem: (key: string) => { values.delete(key); },
  setItem: (key: string, value: string) => { values.set(key, String(value)); },
};
Object.defineProperty(globalThis, "window", { value: { localStorage: localStorageStub }, configurable: true });
Object.defineProperty(globalThis, "localStorage", { value: localStorageStub, configurable: true });

// Default off: missing/false means the user never explicitly consented.
assert.equal(isForumAutoGenerationEnabled(undefined), false);
assert.equal(isForumAutoGenerationEnabled({}), false);
assert.equal(isForumAutoGenerationEnabled({ enableForumAutoGeneration: false }), false);
assert.equal(isForumAutoGenerationEnabled({ enableForumAutoGeneration: true }), true);

// Manual homepage refresh budget: planned + 4 total AI calls.
assert.equal(forumRefreshAiCallBudget(4), 8);
assert.equal(forumRefreshAiCallBudget(8), 12);

const now = 60_000_000;
const identity: UserIdentity = { id: "identity-a", name: "小梨花", avatar: "user.png", signature: "", bio: "" };
const baseSettings = {
  apiKey: "test-key",
  selectedModel: "test-model",
  apiEndpoint: "https://example.invalid/v1",
  identities: [identity],
} as UserSettings;
const enabledSettings = { ...baseSettings, enableForumAutoGeneration: true } as UserSettings;
const thread = createForumThread({
  id: "thread-user",
  identity,
  title: "水管漏水怎么办",
  body: "家里水管漏水，想讨论可靠的维修办法。",
  anonymous: false,
  now,
});
assert.equal(commitForumMutation({ threads: [thread], replies: [], activityTasks: [] }).success, true);

const runtimeContext = (settings: UserSettings) => ({
  ownerIdentityId: identity.id,
  relationships: [],
  characters: [],
  messages: [],
  memories: [],
  worldBookEntries: [],
  settings,
  now: () => now,
  random: () => 0,
});

// Posting while off: no initial replies, no local template fallback, and no
// activity task is recorded (the once-only slot is not consumed).
assert.deepEqual(await scheduleInitialForumReplies(runtimeContext(baseSettings), thread.id), []);
let snapshot = getForumSnapshotForIdentity(identity.id);
assert.equal(snapshot.replies.length, 0, "no template fallback reply while automatic generation is off");
assert.equal(snapshot.activityTasks.length, 0, "no activity task recorded while off");

// Replying while off: no automatic response batch, still no task recorded.
assert.deepEqual(await scheduleForumUserInteraction(runtimeContext(baseSettings), thread.id, 2), []);
snapshot = getForumSnapshotForIdentity(identity.id);
assert.equal(snapshot.replies.length, 0);
assert.equal(snapshot.activityTasks.length, 0);

// Like-triggered activity: zero AI calls while off even when the probability
// roll would generate; one call once enabled; manual refresh works while off.
const activityInput = (settings: UserSettings, trigger: "like-engagement" | "manual-thread-refresh", counter: { calls: number }) => ({
  trigger,
  ownerIdentityId: identity.id,
  thread,
  existingReplies: [],
  relationships: [],
  characters: [],
  messages: [],
  memories: [],
  worldBookEntries: [],
  settings,
  now,
  random: () => 0.1,
  aiCall: async () => {
    counter.calls += 1;
    return { text: JSON.stringify({ body: "先关总阀，再联系物业确认维修安排。", anonymous: false, replyToFloor: null }) };
  },
});
const likeOff = { calls: 0 };
const likeOffResult = await generateThreadActivity(activityInput(baseSettings, "like-engagement", likeOff));
assert.equal(likeOffResult.outcome, "no-update");
assert.equal(likeOff.calls, 0, "like-engagement makes zero AI calls while off");

const likeOn = { calls: 0 };
const likeOnResult = await generateThreadActivity(activityInput(enabledSettings, "like-engagement", likeOn));
assert.equal(likeOnResult.outcome, "replies");
assert.equal(likeOn.calls, 1, "like-engagement generates once enabled");

const manualOff = { calls: 0 };
const manualOffResult = await generateThreadActivity(activityInput(baseSettings, "manual-thread-refresh", manualOff));
assert.equal(manualOffResult.outcome, "replies");
assert.equal(manualOff.calls, 1, "manual thread refresh still generates while off");

// Homepage refresh cap: with every candidate invalid, an 8-post refresh
// stops at planned + 4 = 12 AI calls instead of the previous worst case 32.
let invalidCalls = 0;
const invalidRefresh = await generateForumThreads({
  ownerIdentityId: identity.id,
  count: 8,
  trigger: "refresh",
  relationships: [],
  characters: [],
  messages: [],
  memories: [],
  worldBookEntries: [],
  existingThreads: [],
  settings: baseSettings,
  now,
  random: () => 0.9,
  aiCall: async () => {
    invalidCalls += 1;
    return { text: "not-json" };
  },
});
assert.equal(invalidRefresh.threads.length, 0);
assert.equal(invalidCalls, 12, "refresh AI calls are capped at planned + 4");

// A healthy 4-post manual refresh still completes within its budget of 8,
// and manual refresh is not gated by the automatic switch.
let validCalls = 0;
const validRefresh = await generateForumThreads({
  ownerIdentityId: identity.id,
  count: 4,
  trigger: "refresh",
  relationships: [],
  characters: [],
  messages: [],
  memories: [],
  worldBookEntries: [],
  existingThreads: [],
  settings: baseSettings,
  now,
  random: () => 0.9,
  aiCall: async () => {
    validCalls += 1;
    return {
      text: JSON.stringify({
        title: `水管维修讨论 ${validCalls}`,
        body: `家里水管漏水第 ${validCalls} 次，想讨论可靠的维修办法。`,
        anonymous: false,
        replies: [
          { body: `水管漏水最好先关闭总阀，再联系维修人员 ${validCalls}。`, displayName: "虚拟回帖人", replyToFloor: null },
          { body: `水管漏水时可以先拍照记录漏点和水表读数，再和物业确认维修责任 ${validCalls}。`, displayName: "邻居用户", replyToFloor: null },
          { body: `水管漏水如果涉及公共管道，建议同时留好报修单号，后续沟通会更方便 ${validCalls}。`, displayName: "经验用户", replyToFloor: null },
        ],
      }),
    };
  },
});
assert.equal(validRefresh.threads.length, 4, "manual homepage refresh still generates while automatic generation is off");
assert.ok(validCalls <= forumRefreshAiCallBudget(4), `valid refresh used ${validCalls} calls, over budget`);

const types = readFileSync(new URL("../src/types.ts", import.meta.url), "utf8");
assert.match(types, /enableForumAutoGeneration\?: boolean;/);
const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
assert.match(app, /enableForumAutoGeneration: false,/);

// The like gate in AppForum runs before the once-per-thread evaluation
// quota check, so liking while off does not consume the quota.
const appForum = readFileSync(new URL("../src/components/AppForum.tsx", import.meta.url), "utf8");
const likeGateIndex = appForum.indexOf('trigger === "like-engagement" && !isForumAutoGenerationEnabled(settings)');
const quotaIndex = appForum.indexOf("hasEvaluatedLikeEngagement(currentTasks, activeIdentity.id, thread.id)");
assert.ok(likeGateIndex >= 0 && quotaIndex > likeGateIndex, "like gate must precede the evaluation quota check");
// Manual homepage refresh entry remains ungated.
assert.match(appForum, /const runRefreshGeneration = async \(\) => \{/);
assert.doesNotMatch(appForum, /runRefreshGeneration = async \(\) => \{\s*if \(!isForumAutoGenerationEnabled/);

// Story reader comments: own comment saved, automatic follow-ups gated.
const storyHook = readFileSync(new URL("../src/features/forumStory/hooks/useForumStoryReaderActions.ts", import.meta.url), "utf8");
assert.match(storyHook, /if \(!isForumAutoGenerationEnabled\(settings\)\) return;\s*void ForumStoryCommentService\.generateStoryComments/);

const appSettings = readFileSync(new URL("../src/components/AppSettings.tsx", import.meta.url), "utf8");
assert.match(appSettings, /aria-checked=\{settings\.enableForumAutoGeneration === true\}/);
assert.match(appSettings, /handleSave\(\{ enableForumAutoGeneration: settings\.enableForumAutoGeneration !== true \}\)/);

console.log("Forum automatic generation settings: default-off, manual exemption, like quota and refresh cap checks passed");
