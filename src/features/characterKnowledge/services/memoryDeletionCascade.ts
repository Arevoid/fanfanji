import type { KnowledgeClaim } from "../../../domain/characterKnowledge/characterKnowledgeTypes";
import { invalidateMemoryCaches } from "../../../core/storage/memoryCacheInvalidation";
import { queueSemanticMemoryCleanup } from "../../../core/storage/repositories/semanticMemoryIndexRepository";
import { deleteTruthVectorIndexForRelations } from "./truthVectorIndexService";

/**
 * Full-text copies that used to outlive deletion: the pending-review history
 * (before/after claim copies) and the legacy migration snapshot (characters,
 * relationships, memories and claims). Deletion paths filter both so deleted
 * content cannot be read back or resurrected from them.
 */
export const MEMORY_REVIEW_HISTORY_STORAGE_KEY = "phone_memory_review_actions_v1";
export const MEMORY_LEGACY_SNAPSHOT_STORAGE_KEY = "phone_memory_continuity_legacy_snapshot_v1";

interface ReviewActionLike { before?: KnowledgeClaim; after?: KnowledgeClaim }

export function filterMemoryReviewHistory<T extends ReviewActionLike>(
  actions: readonly T[],
  shouldRemove: (claim: KnowledgeClaim) => boolean,
): T[] {
  return actions.filter((action) => ![action.before, action.after]
    .some((claim) => claim && shouldRemove(claim)));
}

interface LegacySnapshotLike {
  version?: number;
  characters?: Array<Record<string, unknown>>;
  relationships?: Array<Record<string, unknown>>;
  memories?: Array<Record<string, unknown>>;
  claims?: KnowledgeClaim[];
  /** Id-only coverage ledger retained after the plaintext snapshot is deleted. */
  claimIds?: string[];
  memoryHistory?: Array<Record<string, unknown>>;
  [key: string]: unknown;
}

export interface LegacySnapshotFilter {
  claimIds?: ReadonlySet<string>;
  relationIds?: ReadonlySet<string>;
  characterIds?: ReadonlySet<string>;
  /** Exact statements being forgotten; copies containing them are scrubbed. */
  statements?: readonly string[];
}

const containsStatement = (value: unknown, statements: readonly string[]): boolean =>
  typeof value === "string" && statements.some((statement) => statement && value.includes(statement));

export function filterLegacyMemorySnapshot<T extends LegacySnapshotLike>(
  snapshot: T,
  filter: LegacySnapshotFilter,
): T {
  const claimIds = filter.claimIds || new Set<string>();
  const relationIds = filter.relationIds || new Set<string>();
  const characterIds = filter.characterIds || new Set<string>();
  const statements = (filter.statements || []).filter(Boolean);
  const scopedOut = (record: Record<string, unknown>): boolean =>
    (typeof record.relationId === "string" && relationIds.has(record.relationId))
    || (typeof record.characterId === "string" && characterIds.has(record.characterId));
  const scrubCompressed = (record: Record<string, unknown>): Record<string, unknown> =>
    containsStatement(record.compressedMemory, statements)
      ? { ...record, compressedMemory: undefined }
      : record;
  const memoryOut = (record: Record<string, unknown>): boolean => scopedOut(record)
    || (Array.isArray(record.sourceKnowledgeClaimIds)
      && record.sourceKnowledgeClaimIds.some((id) => typeof id === "string" && claimIds.has(id)))
    || containsStatement(record.content, statements);
  return {
    ...snapshot,
    ...(Array.isArray(snapshot.characters) ? {
      characters: snapshot.characters
        .filter((record) => !(typeof record.id === "string" && characterIds.has(record.id)))
        .map(scrubCompressed),
    } : {}),
    ...(Array.isArray(snapshot.relationships) ? {
      relationships: snapshot.relationships
        .filter((record) => !(typeof record.id === "string" && relationIds.has(record.id)) && !scopedOut(record))
        .map(scrubCompressed),
    } : {}),
    ...(Array.isArray(snapshot.memories) ? { memories: snapshot.memories.filter((record) => !memoryOut(record)) } : {}),
    ...(Array.isArray(snapshot.memoryHistory) ? { memoryHistory: snapshot.memoryHistory.filter((record) => !memoryOut(record)) } : {}),
    ...(Array.isArray(snapshot.claims) ? {
      claims: snapshot.claims.filter((claim) => !claimIds.has(claim.id)
        && !relationIds.has(claim.relationId) && !characterIds.has(claim.characterId)
        && !statements.includes(claim.statement)),
    } : {}),
    ...(Array.isArray(snapshot.claimIds) ? {
      claimIds: snapshot.claimIds.filter((id) => !claimIds.has(id)),
    } : {}),
  };
}

/**
 * Empty-but-valid snapshot: migration finished, plaintext copy deleted.
 * Only source claim ids remain so coverage counts stay reconcilable.
 */
export const emptyLegacyMemorySnapshot = (claimIds: readonly string[] = []) => ({
  version: 1, characters: [], relationships: [], memories: [], claims: [],
  claimIds: [...new Set(claimIds)],
});

/**
 * Unified post-deletion cleanup for single-record memory deletions:
 * invalidate derived caches and queue semantic/truth-vector index removal so
 * a deleted record cannot keep surfacing through semantic recall.
 */
export function cleanupAfterMemoryRecordDeletion(relationId?: string, characterId?: string): void {
  invalidateMemoryCaches();
  queueSemanticMemoryCleanup(relationId ? [relationId] : [], characterId ? [characterId] : []);
  void deleteTruthVectorIndexForRelations(relationId ? [relationId] : [], characterId ? [characterId] : []);
}
