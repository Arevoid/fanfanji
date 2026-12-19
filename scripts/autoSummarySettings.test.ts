import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import {getChatArchiveRoundLimit, resolveArchiveCursorAfterRemoval, selectImmediateSummarySegment} from "../src/domain/memory/chatArchiveTurns";
import type { Message } from "../src/types";

const appChat = readFileSync(new URL("../src/components/AppChat.tsx", import.meta.url), "utf8");
const appMemory = readFileSync(new URL("../src/components/AppMemory.tsx", import.meta.url), "utf8");
const sideEffects = readFileSync(new URL("../src/features/chat/controllers/chatSideEffectController.ts", import.meta.url), "utf8");

assert.doesNotMatch(appChat, /对话后台自动归档/);
assert.match(appMemory, /开启自动总结/);
assert.doesNotMatch(appMemory, /type="checkbox"/);
assert.match(appMemory, /enableAutoSummary: modalEnableAutoSummary/);
assert.match(appMemory, /DEFAULT_AUTO_SUMMARY_ROUNDS = 50/);
assert.match(appMemory, /min="10"/);
assert.match(appMemory, /max="100"/);
assert.match(appMemory, /step="10"/);
assert.match(sideEffects, /enableAutoSummary !== false/);
assert.match(sideEffects, /const configuredRounds = input\.activeCharacter\.summaryTriggerRound/);
assert.equal(getChatArchiveRoundLimit(),50);
assert.equal(getChatArchiveRoundLimit(20),20);
assert.equal(getChatArchiveRoundLimit(200),100);

// Editing/deleting must not restart summarization from the beginning, and
// immediate summary must walk forward from the cursor without skipping.
const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
assert.doesNotMatch(app, /lastImmediateSummaryMsgId:undefined/);
assert.match(app, /selectImmediateSummarySegment\(charMsgs, relation\.lastImmediateSummaryMsgId, rounds\)/);
const segMessages = Array.from({length: 12}, (_, i) => ({
  id: `m-${i}`, characterId: "c", relationId: "r",
  sender: i % 2 === 0 ? "user" : "character", content: `msg ${i}`, timestamp: i,
})) as Message[];
assert.deepEqual(
  selectImmediateSummarySegment(segMessages, "m-3", 2).map((m) => m.id),
  ["m-4", "m-5", "m-6", "m-7"],
  "immediate summary takes the first unarchived turns after the cursor, not the most recent",
);
assert.deepEqual(selectImmediateSummarySegment(segMessages, "m-11", 5), [], "nothing unarchived means no re-burn");
assert.equal(resolveArchiveCursorAfterRemoval(segMessages, new Set(["m-5"]), "m-5"), "m-4",
  "deleted cursor continues from the nearest surviving earlier message");
assert.equal(resolveArchiveCursorAfterRemoval(segMessages, new Set(["m-5"]), "m-3"), "m-3",
  "surviving cursor is unchanged");

console.log("Automatic summary settings: acceptance checks passed");
