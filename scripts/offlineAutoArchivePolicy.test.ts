import assert from "node:assert/strict";
import {
  automaticOfflineArchiveBlockReason,
  OFFLINE_AUTO_ARCHIVE_FAILURE_COOLDOWN_MS,
} from "../src/domain/memory/offlineArchivePolicy";
import {
  buildOfflineHandoffTimelinePromptBlock,
  buildPendingOfflineHandoffPromptBlock,
  OFFLINE_HANDOFF_PROMPT_MAX_TOKENS,
} from "../src/domain/memory/offlineMemorySync";
import { estimatePromptTokens } from "../src/domain/offlineStory/offlinePromptBudget";
import type { MemoryItem, OfflineStory } from "../src/types";

// enableAutoSummary: absent means enabled; any participant off blocks the
// whole automatic batch; manual always bypasses.
assert.equal(automaticOfflineArchiveBlockReason({ syncIntent: "automatic_end", participants: [{}] }), null);
assert.equal(automaticOfflineArchiveBlockReason({ syncIntent: "automatic_end", participants: [{ enableAutoSummary: true }, {}] }), null);
assert.equal(
  automaticOfflineArchiveBlockReason({ syncIntent: "automatic_end", participants: [{ enableAutoSummary: true }, { enableAutoSummary: false }] }),
  "auto_summary_disabled",
);
assert.equal(
  automaticOfflineArchiveBlockReason({ syncIntent: "manual_settings", participants: [{ enableAutoSummary: false }] }),
  null,
  "manual sync bypasses the auto-summary gate",
);

// Failure cooldown: 10 minutes for automatic triggers, manual bypasses.
const failedAt = 1_000_000;
assert.equal(
  automaticOfflineArchiveBlockReason({ syncIntent: "automatic_end", participants: [{}], lastFailureAt: failedAt, now: failedAt + OFFLINE_AUTO_ARCHIVE_FAILURE_COOLDOWN_MS - 1 }),
  "failure_cooldown",
);
assert.equal(
  automaticOfflineArchiveBlockReason({ syncIntent: "automatic_end", participants: [{}], lastFailureAt: failedAt, now: failedAt + OFFLINE_AUTO_ARCHIVE_FAILURE_COOLDOWN_MS }),
  null,
);
assert.equal(
  automaticOfflineArchiveBlockReason({ syncIntent: "manual_settings", participants: [{}], lastFailureAt: failedAt, now: failedAt + 1 }),
  null,
  "manual sync bypasses the failure cooldown",
);

// Return-to-online anchor: huge transcript + cumulative summary are
// allocated inside the 9,000-token budget, head/tail preserved, no throw.
const hugeTranscript = `线下开头标记${"经".repeat(30_000)}线下结尾标记`;
const hugeSummary = `摘要开头标记${"摘".repeat(30_000)}摘要结尾标记`;
const story = {
  id: "story-huge",
  characterId: "char-1",
  relationId: "relation-1",
  conversationId: "conv-1",
  ownerIdentityId: "user-1",
  title: "长剧情",
  mode: "continue",
  createdAt: 1,
  updatedAt: 2,
  messages: [
    { id: "m1", characterId: "char-1", sender: "user", content: hugeTranscript, timestamp: 10 },
    { id: "m2", characterId: "char-1", sender: "character", content: "好。", timestamp: 11 },
  ],
  onlineHandoff: {
    status: "pending",
    createdAt: 12,
    startedAt: 10,
    endedAt: 11,
    sourceMessageIds: ["m1", "m2"],
  },
} as unknown as OfflineStory;
const summaryMemory = {
  id: "summary-1",
  characterId: "char-1",
  relationId: "relation-1",
  content: hugeSummary,
  timestamp: 11,
  importance: 4,
  isManual: false,
} as MemoryItem;
const anchor = buildPendingOfflineHandoffPromptBlock({
  story,
  characterName: "角色",
  userName: "用户",
  currentOnlineAt: 20,
  summaryMemory,
});
assert.ok(
  estimatePromptTokens(anchor) <= OFFLINE_HANDOFF_PROMPT_MAX_TOKENS,
  `anchor within budget, got ${estimatePromptTokens(anchor)}`,
);
assert.match(anchor, /线下开头标记/);
assert.match(anchor, /线下结尾标记/);
assert.match(anchor, /摘要开头标记/);
assert.match(anchor, /摘要结尾标记/);
assert.match(anchor, /强制连续性规则/);
assert.equal(story.messages[0].content, hugeTranscript, "stored original untouched");
assert.equal(summaryMemory.content, hugeSummary, "stored summary untouched");

// Timeline block with a huge cumulative memory is likewise capped.
const timeline = buildOfflineHandoffTimelinePromptBlock({
  memory: { ...summaryMemory, content: `记忆开头${"记".repeat(40_000)}记忆结尾` },
  currentOnlineAt: 20,
});
assert.ok(estimatePromptTokens(timeline) <= OFFLINE_HANDOFF_PROMPT_MAX_TOKENS);
assert.match(timeline, /记忆开头/);
assert.match(timeline, /记忆结尾/);

console.log("PASS offline auto-archive gates, failure cooldown and handoff anchor budget");
