import assert from "node:assert/strict";
import type { Character, UserSettings } from "../src/types";
import {
  resolveGroupAwarenessMaxMembers,
  resolveGroupAwarenessMode,
  runGroupAwarenessPool,
  selectGroupAwarenessCandidates,
} from "../src/features/chat/services/groupAwarenessPolicy";
import { generateIsolatedGroupChatReplies } from "../src/features/chat/services/groupChatService";

// Resolvers: missing/invalid fall back to limited / 3.
assert.equal(resolveGroupAwarenessMode(undefined), "limited");
assert.equal(resolveGroupAwarenessMode({} as UserSettings), "limited");
assert.equal(resolveGroupAwarenessMode({ groupAwarenessMode: "off" }), "off");
assert.equal(resolveGroupAwarenessMode({ groupAwarenessMode: "full" }), "full");
assert.equal(resolveGroupAwarenessMode({ groupAwarenessMode: "bogus" as any }), "limited");
assert.equal(resolveGroupAwarenessMaxMembers(undefined), 3);
assert.equal(resolveGroupAwarenessMaxMembers({ groupAwarenessMaxMembers: 0 }), 3);
assert.equal(resolveGroupAwarenessMaxMembers({ groupAwarenessMaxMembers: 5 }), 5);

const candidate = (id: string, contextLength: number, remark?: string) => ({
  member: { id, name: `成员${id}`, remark },
  privateContext: `秘密${id}`.padEnd(contextLength, "x"),
});
const six = [candidate("a", 10), candidate("b", 50), candidate("c", 30), candidate("d", 40), candidate("e", 20), candidate("f", 60, "小六")];

assert.deepEqual(selectGroupAwarenessCandidates(six, { mode: "off", maxMembers: 3 }), [], "off selects none");
assert.deepEqual(
  selectGroupAwarenessCandidates(six, { mode: "full", maxMembers: 3 }).map((entry) => entry.member.id),
  ["a", "b", "c", "d", "e", "f"],
  "full selects everyone in original order",
);
// Limited without mentions: longest private contexts win (f, b, d), result in
// original candidate order.
assert.deepEqual(
  selectGroupAwarenessCandidates(six, { mode: "limited", maxMembers: 3 }).map((entry) => entry.member.id),
  ["b", "d", "f"],
  "limited picks at most K by private-context length",
);
// Mentioned member (by remark) jumps the queue ahead of longer contexts.
assert.deepEqual(
  selectGroupAwarenessCandidates(six, { mode: "limited", maxMembers: 2, mentionText: "@小六 你怎么看，成员a也说说" })
    .map((entry) => entry.member.id),
  ["a", "f"],
  "mentioned members win limited slots",
);
assert.equal(selectGroupAwarenessCandidates(six.slice(0, 2), { mode: "limited", maxMembers: 3 }).length, 2);

// Pool: bounded concurrency, parallel, input-order results, failure neutral.
{
  let active = 0;
  let maxActive = 0;
  const results = await runGroupAwarenessPool([30, 5, 20, 1, 10, 15], async (delay) => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    await new Promise((resolve) => setTimeout(resolve, delay));
    active -= 1;
    if (delay === 20) throw new Error("timeout");
    return "gentle" as const;
  });
  assert.equal(maxActive, 3, "pool runs at most 3 decision calls at once");
  assert.deepEqual(results.map((entry) => entry.item), [30, 5, 20, 1, 10, 15], "results keep input order");
  assert.deepEqual(
    results.map((entry) => entry.action),
    ["gentle", "gentle", "neutral", "gentle", "gentle", "gentle"],
    "a failed decision settles as neutral for that member only",
  );
  const aborted = await runGroupAwarenessPool([1, 2], async () => "gentle" as const, { signal: AbortSignal.abort() });
  assert.deepEqual(aborted.map((entry) => entry.action), ["neutral", "neutral"], "aborted pool makes no calls");
}

// Integration through generateIsolatedGroupChatReplies.
const members: Character[] = six.map((entry) => ({
  id: entry.member.id, name: entry.member.name, remark: entry.member.remark,
  avatar: "", personality: "温和", backstory: "",
}));
const privateContextByMemberId = new Map(six.map((entry) => [entry.member.id, entry.privateContext]));
async function runGroup(settings: Partial<UserSettings>, mentionText = "") {
  const calls: string[] = [];
  let finalInstruction = "";
  let active = 0;
  let maxActive = 0;
  await generateIsolatedGroupChatReplies({
    decideMemberAwareness: async (input) => {
      calls.push(input.member.id);
      active += 1;
      maxActive = Math.max(maxActive, active);
      // Privacy isolation: a decision request only ever carries its own
      // member's private context, never another member's.
      for (const other of members.filter((member) => member.id !== input.member.id)) {
        assert.doesNotMatch(input.privateContext, new RegExp(`秘密${other.id}`));
      }
      assert.match(input.privateContext, new RegExp(`秘密${input.member.id}`));
      await new Promise((resolve) => setTimeout(resolve, 5));
      active -= 1;
      return input.member.id === "b" ? "gentle" : "private_followup";
    },
    awarenessMentionText: mentionText,
    userName: "用户", groupName: "测试群", groupId: "group",
    settings: settings as UserSettings,
    groupMembers: members,
    worldBookEntries: [],
    groupWorldBookBlocks: { at_depth: [], allTriggered: [], formattedAll: "" } as any,
    groupWorldContext: "",
    historyText: "用户: 大家好",
    hasUserMessage: true,
    groupAtDepthInjections: new Map(),
    memberAtDepthInjections: new Map(),
    privateContextByMemberId,
    publicMemberDefinitions: members.map((member) => `[群聊成员 ${member.name}]`),
    disableBracketActions: false,
    generateTurn: async (input) => {
      finalInstruction = input.prompt.systemInstruction;
      return { members: [], messages: [] };
    },
    createRouteId: () => "route",
    createReplyId: () => "reply",
    currentTime: () => 1,
  });
  return { calls, finalInstruction, maxActive };
}

{
  const off = await runGroup({ groupAwarenessMode: "off" });
  assert.equal(off.calls.length, 0, "off mode makes zero awareness calls");
  assert.equal(off.finalInstruction.split("按群内公开话题自然回应").length - 1, 6, "off mode is neutral for every member");
  assert.doesNotMatch(off.finalInstruction, /秘密/);
}
{
  // Default settings: limited to 3, mentioned member included.
  const limited = await runGroup({}, "@小六 在吗");
  assert.ok(limited.calls.length <= 3, "limited mode calls at most K members");
  assert.deepEqual(new Set(limited.calls), new Set(["b", "d", "f"]), "mentioned + longest contexts selected");
  assert.doesNotMatch(limited.finalInstruction, /秘密/, "private context never enters the public request");
}
{
  const full = await runGroup({ groupAwarenessMode: "full" });
  assert.deepEqual(new Set(full.calls), new Set(members.map((member) => member.id)), "full mode asks every member");
  assert.equal(full.calls.length, 6);
  assert.ok(full.maxActive > 1 && full.maxActive <= 3, "full mode still runs through the pool of 3");
  assert.match(full.finalInstruction, /语气温和/);
  assert.doesNotMatch(full.finalInstruction, /秘密/);
}

console.log("PASS group awareness policy: off zero calls, limited ≤K with mention priority, full all members via pool, privacy isolation preserved");
