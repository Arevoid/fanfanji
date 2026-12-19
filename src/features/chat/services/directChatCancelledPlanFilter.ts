import type { KnowledgeClaim } from "../../../domain/characterKnowledge/characterKnowledgeTypes";
import type { MemoryExtractionCandidateV2 } from "../../../domain/memory/memoryExtractionSchema";
import { getRuntimeExtractionLineage } from "../../characterKnowledge/services/knowledgeExtractionProtocol";

/**
 * Cancelled-plan brake for direct-chat memory extraction.
 *
 * This is the one production rule that survived the memory-admission-v2
 * shadow layer: when the extraction model itself marks a plan candidate as
 * cancelled, the corresponding accepted plan claim is dropped instead of
 * being written as an active plan. Everything else the shadow layer
 * evaluated (temporary preferences, scene-only content, belief routing,
 * long-evidence campaigns, promotion gates) never had write authority and
 * has been retired.
 *
 * The predicate is deliberately narrow and fail-open. A claim is suppressed
 * only when every condition holds:
 *
 *   1. the accepted claim is a plan;
 *   2. exactly one structured candidate pairs with it, and that candidate
 *      pairs with no other accepted claim (unique pairing both ways);
 *   3. the paired candidate is a plan whose planLifecycle is "cancelled";
 *   4. the claim scope matches the extraction scope exactly;
 *   5. every source ref on both sides is inside the allowed source set for
 *      this extraction batch.
 *
 * Pairing prefers the runtime lineage token the parser attaches to both
 * projections of one raw model item (hydrated across the backend DTO
 * boundary by the lineage transport sidecar). When either side has no
 * lineage — an older server, a repaired response, a capacity-split merge —
 * pairing falls back to source-message set equality plus temporal status.
 * When both sides carry lineage and they differ, the pair is rejected
 * outright: structural similarity must not override a known mismatch.
 *
 * Any exception, missing signal, or ambiguity returns the claims unchanged.
 * The model not emitting the signal at all is the normal fail-open path.
 */

export interface DirectChatCancelledPlanScope {
  characterId: string;
  relationId: string;
  userIdentityId: string;
  conversationId: string;
}

export interface DirectChatCancelledPlanFilterResult {
  /** Accepted claims with cancelled plans removed; input order preserved. */
  filteredAcceptedClaims: KnowledgeClaim[];
  /** How many claims the brake suppressed in this batch. */
  suppressedCount: number;
}

const normalizeRefs = (refs: readonly string[] | undefined): string[] =>
  Array.from(new Set((refs || []).map((ref) => ref.trim()).filter(Boolean))).sort();

const sameRefSet = (left: readonly string[], right: readonly string[]): boolean =>
  left.length === right.length && left.every((ref, index) => ref === right[index]);

const refsWithinAllowed = (refs: readonly string[], allowed: ReadonlySet<string>): boolean =>
  refs.length > 0 && refs.every((ref) => allowed.has(ref));

const scopeMatchesExactly = (claim: KnowledgeClaim, scope: DirectChatCancelledPlanScope): boolean =>
  claim.characterId === scope.characterId
  && claim.relationId === scope.relationId
  && claim.userIdentityId === scope.userIdentityId
  && claim.conversationId === scope.conversationId;

/**
 * Whether one structured candidate describes one accepted claim. Lineage is
 * authoritative when both sides have it; the structural fallback applies
 * only when at least one side never received a token.
 */
function candidatePairsWithClaim(
  candidate: MemoryExtractionCandidateV2,
  claim: KnowledgeClaim,
): boolean {
  const candidateLineage = getRuntimeExtractionLineage(candidate);
  const claimLineage = getRuntimeExtractionLineage(claim);
  if (candidateLineage && claimLineage) return candidateLineage === claimLineage;
  return claim.temporalStatus === candidate.temporalStatus
    && sameRefSet(normalizeRefs(claim.source.messageIds), normalizeRefs(candidate.sourceMessageIds));
}

/**
 * Apply the cancelled-plan brake to one extraction batch. Pure and
 * synchronous: no storage, provider, or policy calls, and the input arrays
 * are never mutated.
 */
export function filterCancelledPlanClaims(input: {
  claims: readonly KnowledgeClaim[];
  structuredCandidatesV2?: readonly MemoryExtractionCandidateV2[];
  scope: DirectChatCancelledPlanScope;
  allowedSourceMessageIds: ReadonlySet<string>;
}): DirectChatCancelledPlanFilterResult {
  const unchanged: DirectChatCancelledPlanFilterResult = {
    filteredAcceptedClaims: [...input.claims],
    suppressedCount: 0,
  };
  try {
    const candidates = input.structuredCandidatesV2 || [];
    if (input.claims.length === 0 || candidates.length === 0) return unchanged;

    // Pair every candidate with the accepted claims it describes first, so
    // uniqueness can be checked in both directions before anything is
    // suppressed. A candidate describing two claims (or a claim described
    // by two candidates) is ambiguous and suppresses nothing.
    const claimsByCandidate = candidates.map((candidate) =>
      input.claims.filter((claim) => candidatePairsWithClaim(candidate, claim)));
    const candidatesByClaim = new Map<KnowledgeClaim, MemoryExtractionCandidateV2[]>();
    candidates.forEach((candidate, index) => {
      for (const claim of claimsByCandidate[index] || []) {
        const paired = candidatesByClaim.get(claim) || [];
        paired.push(candidate);
        candidatesByClaim.set(claim, paired);
      }
    });

    const suppressed = new Set<KnowledgeClaim>();
    candidates.forEach((candidate, index) => {
      if (candidate.kind !== "plan" || candidate.planLifecycle !== "cancelled") return;
      const pairedClaims = claimsByCandidate[index] || [];
      if (pairedClaims.length !== 1) return;
      const claim = pairedClaims[0]!;
      if ((candidatesByClaim.get(claim) || []).length !== 1) return;
      if (claim.kind !== "plan") return;
      if (!scopeMatchesExactly(claim, input.scope)) return;
      if (!refsWithinAllowed(normalizeRefs(claim.source.messageIds), input.allowedSourceMessageIds)) return;
      if (!refsWithinAllowed(normalizeRefs(candidate.sourceMessageIds), input.allowedSourceMessageIds)) return;
      suppressed.add(claim);
    });

    if (suppressed.size === 0) return unchanged;
    return {
      filteredAcceptedClaims: input.claims.filter((claim) => !suppressed.has(claim)),
      suppressedCount: suppressed.size,
    };
  } catch {
    // Fail-open: a brake malfunction must never lose or block a legacy write.
    return unchanged;
  }
}
