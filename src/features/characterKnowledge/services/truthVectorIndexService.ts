import type { CharacterTruthScope, ConversationSummaryRecord, KnowledgeClaim } from "../../../domain/characterKnowledge/characterKnowledgeTypes";
import { buildSemanticVector, cosineSimilarity } from "../../../domain/memory/semanticVector";
import {
  loadTruthVectorIndexRecords,
  removeTruthVectorIndexRecords,
  saveTruthVectorIndexRecords,
  type TruthVectorIndexRecord,
} from "../../../core/storage/truthVectorIndexDb";

interface TruthVectorCandidate {
  id: string;
  kind: TruthVectorIndexRecord["kind"];
  text: string;
  score: number;
}

const truthVectorScopeKey = (scope: CharacterTruthScope): string => [
  scope.relationId,
  scope.characterId,
  scope.userIdentityId,
  scope.conversationId || "",
].join("\u0000");

export const buildTruthVectorRecords = (
  claims: readonly KnowledgeClaim[],
  summaries: readonly ConversationSummaryRecord[],
  now = Date.now(),
): TruthVectorIndexRecord[] => {
  const records: TruthVectorIndexRecord[] = [];
  claims.filter((claim) => claim.status === "active" && !claim.recallDisabled).forEach((claim) => records.push({
    id: `claim:${claim.id}`,
    kind: "claim",
    scopeKey: truthVectorScopeKey(claim),
    relationId: claim.relationId,
    characterId: claim.characterId,
    userIdentityId: claim.userIdentityId,
    ...(claim.conversationId ? { conversationId: claim.conversationId } : {}),
    // Vectors only: the index must not become a second plaintext copy.
    text: "",
    vector: buildSemanticVector(claim.statement),
    updatedAt: now,
  }));
  summaries.filter((summary) => summary.status === "active").forEach((summary) => records.push({
    id: `episode:${summary.id}`,
    kind: "episode",
    scopeKey: truthVectorScopeKey(summary),
    relationId: summary.relationId,
    characterId: summary.characterId,
    userIdentityId: summary.userIdentityId,
    ...(summary.conversationId ? { conversationId: summary.conversationId } : {}),
    text: "",
    vector: buildSemanticVector(summary.summary),
    updatedAt: now,
  }));
  return records;
};

export const rankTruthVectorCandidates = (
  queryText: string,
  records: readonly Pick<TruthVectorIndexRecord, "id" | "kind" | "text" | "vector">[],
  limit = 8,
): TruthVectorCandidate[] => {
  const queryVector = buildSemanticVector(queryText);
  return records.map((record) => ({
    id: record.id,
    kind: record.kind,
    text: record.text,
    score: cosineSimilarity(queryVector, record.vector),
  })).sort((left, right) => right.score - left.score || left.id.localeCompare(right.id)).slice(0, Math.max(1, limit));
};

let vectorIndexWriteQueue: Promise<void> = Promise.resolve();

/**
 * Rebuild exact-scope vector projections and remove records that no longer
 * have an active canonical claim/summary. Writes are serialized because the
 * chat screen can trigger a rebuild while a claim or summary is still being
 * committed; an older async write must not resurrect stale vectors.
 */
export async function persistTruthVectorIndex(
  claims: readonly KnowledgeClaim[],
  summaries: readonly ConversationSummaryRecord[],
  scope?: CharacterTruthScope,
): Promise<{ success: boolean; count: number }> {
  const records = buildTruthVectorRecords(claims, summaries);
  const targetScopeKeys = new Set<string>(scope ? [truthVectorScopeKey(scope)] : []);
  records.forEach((record) => targetScopeKeys.add(record.scopeKey));
  if (targetScopeKeys.size === 0) return { success: true, count: 0 };

  const currentByScope = new Map<string, TruthVectorIndexRecord[]>();
  records.forEach((record) => {
    const current = currentByScope.get(record.scopeKey) || [];
    current.push(record);
    currentByScope.set(record.scopeKey, current);
  });
  const operation = async (): Promise<{ success: boolean; count: number }> => {
    try {
      for (const scopeKey of targetScopeKeys) {
        const desired = currentByScope.get(scopeKey) || [];
        const existing = await loadTruthVectorIndexRecords(scopeKey);
        const desiredIds = new Set(desired.map((record) => record.id));
        const staleIds = existing.filter((record) => !desiredIds.has(record.id)).map((record) => record.id);
        if (staleIds.length > 0) await removeTruthVectorIndexRecords(staleIds);
        if (desired.length > 0) await saveTruthVectorIndexRecords(desired);
      }
      return { success: true, count: records.length };
    } catch {
      return { success: false, count: records.length };
    }
  };
  const resultPromise = vectorIndexWriteQueue.then(operation, operation);
  vectorIndexWriteQueue = resultPromise.then(() => undefined, () => undefined);
  return resultPromise;
}

export async function loadTruthVectorIndex(scope: CharacterTruthScope): Promise<TruthVectorIndexRecord[]> {
  try {
    return await loadTruthVectorIndexRecords(truthVectorScopeKey(scope));
  } catch {
    return [];
  }
}

/** Delete every vector of one exact scope (forget / relation cleanup). */
export async function deleteTruthVectorIndexForScope(scope: CharacterTruthScope): Promise<void> {
  const scopeKey = truthVectorScopeKey(scope);
  const operation = async (): Promise<void> => {
    try {
      const existing = await loadTruthVectorIndexRecords(scopeKey);
      if (existing.length) await removeTruthVectorIndexRecords(existing.map((record) => record.id));
    } catch { /* no IndexedDB: nothing stored */ }
  };
  const resultPromise = vectorIndexWriteQueue.then(operation, operation);
  vectorIndexWriteQueue = resultPromise.then(() => undefined, () => undefined);
  return resultPromise;
}

/** Delete vectors by relation and/or character (relationship/character deletion). */
export async function deleteTruthVectorIndexForRelations(
  relationIds: readonly string[],
  characterIds: readonly string[] = [],
): Promise<void> {
  const relations = new Set(relationIds.filter(Boolean));
  const characters = new Set(characterIds.filter(Boolean));
  if (!relations.size && !characters.size) return;
  const operation = async (): Promise<void> => {
    try {
      const existing = await loadTruthVectorIndexRecords();
      const stale = existing.filter((record) => relations.has(record.relationId) || characters.has(record.characterId));
      if (stale.length) await removeTruthVectorIndexRecords(stale.map((record) => record.id));
    } catch { /* no IndexedDB: nothing stored */ }
  };
  const resultPromise = vectorIndexWriteQueue.then(operation, operation);
  vectorIndexWriteQueue = resultPromise.then(() => undefined, () => undefined);
  return resultPromise;
}
