import assert from "node:assert/strict";
import type { KnowledgeClaim } from "../src/domain/characterKnowledge/characterKnowledgeTypes";
import type { MemoryExtractionCandidateV2, MemoryPlanLifecycle } from "../src/domain/memory/memoryExtractionSchema";
import { filterCancelledPlanClaims } from "../src/features/chat/services/directChatCancelledPlanFilter";
import {
  copyRuntimeExtractionLineage,
  parseKnowledgeExtractionOutputWithV2,
} from "../src/features/characterKnowledge/services/knowledgeExtractionProtocol";

const scope = {
  characterId: "character-1",
  relationId: "relation-1",
  userIdentityId: "user-1",
  conversationId: "conversation-1",
};
const allowed = new Set(["m1", "m2", "m3"]);

const planClaim = (overrides: Partial<KnowledgeClaim> = {}): KnowledgeClaim => ({
  id: "claim-1",
  ...scope,
  kind: "plan",
  subject: "user",
  statement: "用户计划周末去爬山",
  truthStatus: "asserted",
  temporalStatus: "future",
  confidence: 0.85,
  userConfirmed: false,
  recordedAt: 1,
  status: "active",
  visibility: "relation_private",
  schemaVersion: 1,
  source: {
    kind: "user_message",
    authorship: "user",
    producer: "memory-extractor.chat.v1",
    evidenceKey: "m1",
    messageIds: ["m1"],
    evidenceQuote: "周末去爬山",
  },
  ...overrides,
});

const signal = (planLifecycle: MemoryPlanLifecycle, overrides: Partial<MemoryExtractionCandidateV2> = {}): MemoryExtractionCandidateV2 => ({
  schemaVersion: 2,
  kind: "plan",
  planLifecycle,
  statement: "用户计划周末去爬山",
  temporalStatus: "future",
  sourceMessageIds: ["m1"],
  evidenceQuote: "周末去爬山",
  ...overrides,
});

const run = (
  claims: KnowledgeClaim[],
  structuredCandidatesV2?: MemoryExtractionCandidateV2[],
  allowedSourceMessageIds: ReadonlySet<string> = allowed,
) => filterCancelledPlanClaims({ claims, structuredCandidatesV2, scope, allowedSourceMessageIds });

// Cancelled plan is suppressed and counted.
{
  const claim = planClaim();
  const result = run([claim], [signal("cancelled")]);
  assert.deepEqual(result.filteredAcceptedClaims, []);
  assert.equal(result.suppressedCount, 1);
}

// Active (and every non-cancelled lifecycle) is not suppressed.
for (const lifecycle of ["active", "uncertain", "completed", "unknown"] as const) {
  const claim = planClaim();
  const result = run([claim], [signal(lifecycle)]);
  assert.deepEqual(result.filteredAcceptedClaims, [claim], `${lifecycle} plan passes`);
  assert.equal(result.suppressedCount, 0);
}

// Model emits no v2 signal at all: fail-open, claim passes.
{
  const claim = planClaim();
  assert.deepEqual(run([claim], undefined).filteredAcceptedClaims, [claim]);
  assert.deepEqual(run([claim], []).filteredAcceptedClaims, [claim]);
  assert.equal(run([claim], undefined).suppressedCount, 0);
}

// Non-unique pairing suppresses nothing, in either direction.
{
  const claim = planClaim();
  const twoSignals = run([claim], [signal("cancelled"), signal("cancelled")]);
  assert.deepEqual(twoSignals.filteredAcceptedClaims, [claim], "two signals for one claim is ambiguous");
  assert.equal(twoSignals.suppressedCount, 0);

  const twin = planClaim({ id: "claim-2" });
  const twoClaims = run([claim, twin], [signal("cancelled")]);
  assert.deepEqual(twoClaims.filteredAcceptedClaims, [claim, twin], "one signal for two claims is ambiguous");
  assert.equal(twoClaims.suppressedCount, 0);
}

// Scope mismatch suppresses nothing.
for (const patch of [
  { characterId: "other-character" },
  { relationId: "other-relation" },
  { userIdentityId: "other-user" },
  { conversationId: "other-conversation" },
]) {
  const claim = planClaim(patch);
  const result = run([claim], [signal("cancelled")]);
  assert.deepEqual(result.filteredAcceptedClaims, [claim], `scope mismatch ${JSON.stringify(patch)} passes`);
  assert.equal(result.suppressedCount, 0);
}

// Source refs outside the allowed batch suppress nothing.
{
  const claim = planClaim();
  const foreignSignal = run([claim], [signal("cancelled", { sourceMessageIds: ["m1", "foreign"] })]);
  assert.deepEqual(foreignSignal.filteredAcceptedClaims, [claim], "signal refs outside allowed set pass");

  const foreignClaim = planClaim({
    source: { ...planClaim().source, messageIds: ["foreign"] },
  });
  const foreignPair = run(
    [foreignClaim],
    [signal("cancelled", { sourceMessageIds: ["foreign"] })],
  );
  assert.deepEqual(foreignPair.filteredAcceptedClaims, [foreignClaim], "claim refs outside allowed set pass");
}

// A non-plan claim is never suppressed by a plan signal.
{
  const claim = planClaim({ kind: "fact", temporalStatus: "future" });
  const result = run([claim], [signal("cancelled")]);
  assert.deepEqual(result.filteredAcceptedClaims, [claim]);
  assert.equal(result.suppressedCount, 0);
}

// Temporal mismatch breaks structural pairing.
{
  const claim = planClaim({ temporalStatus: "present" });
  const result = run([claim], [signal("cancelled")]);
  assert.deepEqual(result.filteredAcceptedClaims, [claim]);
}

// Lineage pairing: same raw model item pairs even when source sets differ,
// and a lineage mismatch never falls back to structural similarity.
{
  const raw = JSON.stringify([
    {
      statement: "用户计划周末去爬山",
      kind: "plan",
      subject: "user",
      temporalStatus: "future",
      sourceMessageIds: ["m1"],
      evidenceQuote: "周末去爬山",
      v2: { schemaVersion: 2, kind: "plan", planLifecycle: "cancelled" },
    },
    {
      statement: "用户计划周末去爬山",
      kind: "plan",
      subject: "user",
      temporalStatus: "future",
      sourceMessageIds: ["m1"],
      evidenceQuote: "周末去爬山",
      v2: { schemaVersion: 2, kind: "plan", planLifecycle: "active" },
    },
  ]);
  const parsed = parseKnowledgeExtractionOutputWithV2(raw, allowed);
  assert.equal(parsed.structuredCandidatesV2.length, 2);

  const sameItemClaim = planClaim({
    source: { ...planClaim().source, messageIds: ["m2"] },
  });
  copyRuntimeExtractionLineage(parsed.candidates[0], sameItemClaim);
  const lineageResult = run([sameItemClaim], [parsed.structuredCandidatesV2[0]!]);
  assert.deepEqual(lineageResult.filteredAcceptedClaims, [], "shared lineage pairs despite different source sets");
  assert.equal(lineageResult.suppressedCount, 1);

  const otherItemClaim = planClaim();
  copyRuntimeExtractionLineage(parsed.candidates[1], otherItemClaim);
  const mismatchResult = run([otherItemClaim], [parsed.structuredCandidatesV2[0]!]);
  assert.deepEqual(mismatchResult.filteredAcceptedClaims, [otherItemClaim], "lineage mismatch never uses structural fallback");
  assert.equal(mismatchResult.suppressedCount, 0);
}

// Input arrays are not mutated.
{
  const claim = planClaim();
  const claims = [claim];
  const signals = [signal("cancelled")];
  run(claims, signals);
  assert.deepEqual(claims, [claim]);
  assert.equal(signals.length, 1);
}

console.log("PASS cancelled-plan filter: cancelled suppressed, active/missing/ambiguous/scope-mismatch fail open, lineage pairing authoritative");
