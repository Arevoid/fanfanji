import type { ConversationSummaryRecord, KnowledgeClaim } from "./characterKnowledgeTypes";
import { isEvictableMemoryLayer, memoryLayerOf } from "./memoryLayerPolicy";

export const MEMORY_ARCHIVE_AFTER_MS = 90 * 86_400_000;
/** Dead records (retracted/superseded/stale/skipped) are physically removed after this long. */
export const MEMORY_DEAD_RECORD_RETENTION_MS = 90 * 86_400_000;
/** Soft cap of active claims per character; only evictable layers give way. */
export const MEMORY_ACTIVE_CLAIMS_PER_CHARACTER_LIMIT = 2000;

const isProtectedKnowledge = (claim: KnowledgeClaim) => claim.coreMemory === true || (claim.importance ?? 4) >= 8
  || claim.kind === "preference" || claim.kind === "plan" || ["present", "timeless"].includes(claim.temporalStatus);
/** Archiving changes ranking, never original text, evidence or physical retention. */
export function maintainKnowledgeRetention(claims: readonly KnowledgeClaim[], now: number): KnowledgeClaim[] {
  return claims.map((claim) => {
    if (isProtectedKnowledge(claim)) { const { archivedAt: _archivedAt, ...record } = claim; return record; }
    return claim.status === "active" && claim.temporalStatus === "past" && now - (claim.occurredAt ?? claim.source.statementAt ?? claim.recordedAt) >= MEMORY_ARCHIVE_AFTER_MS
      ? { ...claim, archivedAt: claim.archivedAt ?? now } : claim;
  });
}

/**
 * Age of a dead record counts from when it retired, not from its (possibly
 * decades-old) source time: importing/migrating old material must not make
 * freshly skipped records vanish on the first save. Records dead before this
 * field existed are stamped on their first save after upgrade.
 */
const claimRetiredAt = (claim: KnowledgeClaim, now: number): number => claim.retiredAt ?? now;

/** A record that can no longer be recalled and only waits for physical removal. */
export const isDeadKnowledgeClaim = (claim: KnowledgeClaim): boolean =>
  claim.status === "retracted" || claim.truthStatus === "retracted"
  || Boolean(claim.supersededById) || claim.admissionStatus === "skipped";

/**
 * Physical retention, applied when the repository saves:
 * 1. dead claims (retracted/superseded/skipped) older than 90 days are deleted,
 *    not just flagged — core memories are exempt so a pinned record is never
 *    silently destroyed by housekeeping;
 * 2. per character, active claims above the soft cap evict the lowest
 *    importance, then oldest, episodic/session/event/archive records first.
 *    fact/profile layers and core memories are never evicted, so a store made
 *    only of those may stay above the cap rather than lose durable knowledge.
 * Recent dead records survive so history/undo views keep working.
 */
export function pruneKnowledgeClaims(claims: readonly KnowledgeClaim[], now: number): KnowledgeClaim[] {
  const stamped = claims.map((claim) => {
    if (!isDeadKnowledgeClaim(claim)) {
      return claim.retiredAt === undefined ? claim : { ...claim, retiredAt: undefined };
    }
    return claim.retiredAt === undefined ? { ...claim, retiredAt: claimRetiredAt(claim, now) } : claim;
  });
  const alive = stamped.filter((claim) => claim.coreMemory === true || !isDeadKnowledgeClaim(claim)
    || now - claimRetiredAt(claim, now) < MEMORY_DEAD_RECORD_RETENTION_MS);
  const activeByCharacter = new Map<string, KnowledgeClaim[]>();
  for (const claim of alive) {
    if (claim.status !== "active" || claim.supersededById) continue;
    const rows = activeByCharacter.get(claim.characterId) || [];
    rows.push(claim);
    activeByCharacter.set(claim.characterId, rows);
  }
  const evicted = new Set<KnowledgeClaim>();
  for (const rows of activeByCharacter.values()) {
    let excess = rows.length - MEMORY_ACTIVE_CLAIMS_PER_CHARACTER_LIMIT;
    if (excess <= 0) continue;
    const candidates = rows
      .filter((claim) => claim.coreMemory !== true && isEvictableMemoryLayer(memoryLayerOf(claim)))
      .sort((left, right) => (left.importance ?? 4) - (right.importance ?? 4)
        || (left.emotionImpact ?? 0) - (right.emotionImpact ?? 0)
        || left.recordedAt - right.recordedAt
        || left.id.localeCompare(right.id));
    for (const candidate of candidates) {
      if (excess <= 0) break;
      evicted.add(candidate);
      excess -= 1;
    }
  }
  return evicted.size ? alive.filter((claim) => !evicted.has(claim)) : alive;
}

/** Stale/retracted summaries older than 90 days are physically deleted on save. */
export function pruneConversationSummaries(
  summaries: readonly ConversationSummaryRecord[],
  now: number,
): ConversationSummaryRecord[] {
  return summaries.filter((summary) => summary.status === "active"
    || now - summary.generatedAt < MEMORY_DEAD_RECORD_RETENTION_MS);
}
