import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const appChat = readFileSync(new URL("../src/components/AppChat.tsx", import.meta.url), "utf8");
const hook = readFileSync(new URL("../src/features/chat/hooks/useChatMemoryExtraction.ts", import.meta.url), "utf8");

assert.match(appChat, /useChatMemoryExtraction\(\{/);
assert.doesNotMatch(appChat, /const handleExtractMemories = async/);
assert.match(hook, /MemoryService\.extractMemories/);
assert.match(hook, /commitMemoryWriteBundle/);
assert.match(hook, /appendClaims: appendKnowledgeClaims/);
assert.match(hook, /appendSummaries/);
assert.match(hook, /enqueueConversationSummaryProjection/);
assert.match(hook, /buildCanonicalMemoryCommitSnapshot/);
assert.match(hook, /resolveDirectChatSummaryCutover/);
assert.match(hook, /writeSynchronousSummary/);
assert.match(hook, /canonicalSnapshotAvailable/);
assert.match(hook, /canonicalSnapshot\?\.activeClaims/);
assert.match(hook, /canonicalSnapshot\?\.sourceMessageIds/);
assert.match(hook, /if \(isAutomaticDirectChat && \(!cutoverDecision/);
assert.match(hook, /finalCutoverDecision\.canAdvanceCursor/);
assert.match(hook, /!isAutomaticDirectChat \|\| finalCutoverDecision\.requiresSynchronousFallback/);
assert.match(hook, /canonicalSnapshotAvailable/);
assert.match(hook, /enablePlanLifecycleSignal: true/);
assert.match(hook, /filterCancelledPlanClaims/);
assert.doesNotMatch(hook, /directChatMemoryAdmission|directChatMemorySafetyVeto|directChatMemoryLongEvidence/);
assert.match(hook, /createConversationSummaryRecord/);
assert.match(hook, /kind: "automatic_summary"/);
assert.match(hook, /summaries,/);
assert.match(hook, /Do not move the archive marker past a batch/);
assert.match(hook, /setIsCompressingMemory\(false\)/);
assert.match(hook, /lastArchiveFeedbackRef/);
assert.match(hook, /acceptedTruthCount/);
assert.match(hook, /rejectedCandidateCount/);
assert.match(appChat, /getLastArchiveFeedback/);

console.log("PASS chat memory extraction is isolated behind a relationship-scoped hook");
