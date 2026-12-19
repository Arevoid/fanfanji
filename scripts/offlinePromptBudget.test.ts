import { strict as assert } from "node:assert";
import {
  boundOfflinePrompt,
  estimatePromptTokens,
  truncatePromptTextToEstimatedTokens,
} from "../src/domain/offlineStory/offlinePromptBudget";

const history = Array.from({ length: 80 }, (_, index) => ({
  role: index % 2 === 0 ? "user" : "model",
  text: `第 ${index} 段剧情：` + "角色继续推进当前场景。".repeat(180),
}));
const bounded = boundOfflinePrompt({
  history,
  systemInstruction: "系统规则与人设。".repeat(2_000),
  message: "请继续。".repeat(1_000),
});

assert.equal(bounded.historyWasTrimmed, true);
assert.equal(bounded.systemWasTrimmed, true);
assert.equal(bounded.messageWasTrimmed, true);
assert.ok(estimatePromptTokens(bounded.systemInstruction) <= 6_500);
assert.ok(estimatePromptTokens(bounded.message) <= 1_200);
assert.ok(bounded.history[0].text.includes("较早剧情已压缩"));
assert.ok(estimatePromptTokens(truncatePromptTextToEstimatedTokens("你好".repeat(1_000), 300)) <= 300);


// Cumulative summary: allocated inside the same 9,000-token total budget,
// head/tail preserved, >60,000 chars truncates instead of throwing.
const cumulativeSummary = `摘要开头${"摘".repeat(70_000)}摘要结尾`;
const withCumulative = boundOfflinePrompt({
  history,
  systemInstruction: "系统规则与人设。".repeat(2_000),
  message: "请继续。".repeat(1_000),
  cumulativeSummary,
}, { maxInputTokens: 9_000, maxMessageTokens: 800, maxSystemTokens: 5_000 });
assert.equal(withCumulative.cumulativeSummaryWasTrimmed, true);
assert.ok(estimatePromptTokens(withCumulative.cumulativeSummary) <= 2_700);
assert.match(withCumulative.cumulativeSummary, /摘要开头/);
assert.match(withCumulative.cumulativeSummary, /摘要结尾/);
const totalTokens = estimatePromptTokens(withCumulative.systemInstruction)
  + estimatePromptTokens(withCumulative.message)
  + estimatePromptTokens(withCumulative.cumulativeSummary)
  + withCumulative.history.reduce((total, entry) => total + estimatePromptTokens(entry.text), 0);
assert.ok(totalTokens <= 9_000, `total within 9,000 token budget, got ${totalTokens}`);
assert.equal(cumulativeSummary.length, 70_008, "stored summary original untouched");

// A short cumulative summary passes through untrimmed.
const shortCumulative = boundOfflinePrompt({
  history: [],
  systemInstruction: "人设",
  message: "继续",
  cumulativeSummary: "简短摘要",
}, { maxInputTokens: 9_000, maxMessageTokens: 800, maxSystemTokens: 5_000 });
assert.equal(shortCumulative.cumulativeSummary, "简短摘要");
assert.equal(shortCumulative.cumulativeSummaryWasTrimmed, false);

console.log("Offline prompt budget: context is bounded without mutating the source history");
