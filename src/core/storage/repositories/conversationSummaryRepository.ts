import {
  CONVERSATION_SUMMARY_SCHEMA_VERSION,
  type CharacterTruthScope,
  type ConversationSummaryLayer,
  type ConversationSummaryRecord,
} from "../../../domain/characterKnowledge/characterKnowledgeTypes";
import { isExactTruthScope } from "../../../domain/characterKnowledge/knowledgeConflictPolicy";
import { getConversationSummaryLayer, createConversationSummaryRecord } from "../../../domain/characterKnowledge/conversationSummaryProjection";
import { normalizeKnowledgeClaim } from "../../../domain/characterKnowledge/knowledgeWritePolicy";
import { pruneConversationSummaries } from "../../../domain/characterKnowledge/knowledgeRetentionPolicy";
import { reconcileOfflineSources } from "../../../domain/characterKnowledge/offlineSourceValidity";
import { loadOfflineStories, readOfflineSourceStories } from "./offlineRepository";
import { storageKeys } from "../storageKeys";
import type { StorageResult, StorageWriteResult } from "../storageTypes";
import { readArray, writeArray } from "./repositoryUtils";

const isRecord = (value: unknown): value is Record<string, unknown> => Boolean(value && typeof value === "object" && !Array.isArray(value));
const isNonEmpty = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;
const isFiniteNumber = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const stringArray = (value: unknown): string[] | undefined => Array.isArray(value) && value.every(isNonEmpty)
  ? Array.from(new Set(value.map((item) => item.trim())))
  : undefined;

export function normalizeConversationSummary(value: unknown): ConversationSummaryRecord | undefined {
  if (!isRecord(value)) return undefined;
  const sourceMessageIds = stringArray(value.sourceMessageIds);
  const sourceClaimIds = stringArray(value.sourceClaimIds);
  if (!isNonEmpty(value.id)
    || !isNonEmpty(value.relationId)
    || !isNonEmpty(value.characterId)
    || !isNonEmpty(value.userIdentityId)
    || !isNonEmpty(value.summary)
    || !sourceMessageIds
    || !sourceClaimIds
    || !isFiniteNumber(value.generatedAt)
    || !isNonEmpty(value.generator)
    || (value.canonicalRevision !== undefined && !isNonEmpty(value.canonicalRevision))
    || !isFiniteNumber(value.projectionVersion)
    || !Number.isInteger(value.projectionVersion)
    || value.projectionVersion < 1
    || (value.schemaVersion !== undefined && (!isFiniteNumber(value.schemaVersion) || !Number.isInteger(value.schemaVersion) || value.schemaVersion < 1))
    || (value.rangeStartAt !== undefined && !isFiniteNumber(value.rangeStartAt))
    || (value.rangeEndAt !== undefined && !isFiniteNumber(value.rangeEndAt))
    || !["active", "stale", "retracted"].includes(value.status as string)) return undefined;
  return {
    id: value.id.trim(),
    relationId: value.relationId.trim(),
    characterId: value.characterId.trim(),
    userIdentityId: value.userIdentityId.trim(),
    ...(isNonEmpty(value.conversationId) ? { conversationId: value.conversationId.trim() } : {}),
    ...(isNonEmpty(value.sourceRecordId) ? { sourceRecordId: value.sourceRecordId.trim() } : {}),
    summary: value.summary.trim(),
    ...(["episode", "projection", "legacy"].includes(value.layer as string)
      ? { layer: value.layer as ConversationSummaryLayer }
      : {}),
    ...(isNonEmpty(value.canonicalRevision) ? { canonicalRevision: value.canonicalRevision.trim() } : {}),
    sourceMessageIds,
    ...(isRecord(value.sourceMessageRevisions)&&Object.values(value.sourceMessageRevisions).every(isNonEmpty)?{sourceMessageRevisions:value.sourceMessageRevisions as Record<string,string>}:{}),
    sourceClaimIds,
    ...(isFiniteNumber(value.rangeStartAt) ? { rangeStartAt: value.rangeStartAt } : {}),
    ...(isFiniteNumber(value.rangeEndAt) ? { rangeEndAt: value.rangeEndAt } : {}),
    generatedAt: value.generatedAt,
    generator: value.generator.trim(),
    projectionVersion: value.projectionVersion,
    status: value.status as ConversationSummaryRecord["status"],
    schemaVersion: isFiniteNumber(value.schemaVersion) ? value.schemaVersion : CONVERSATION_SUMMARY_SCHEMA_VERSION,
  };
}

const normalizeSummaryMeaning = (value: string): string => value.trim().replace(/[\s\u200b，。！？、,.!?~～…；;：“”‘’"'（）()【】\[\]{}]/gu, "").toLocaleLowerCase();

const mergeSummary = (left: ConversationSummaryRecord, right: ConversationSummaryRecord): ConversationSummaryRecord => {
  const winner = right.generatedAt >= left.generatedAt ? right : left;
  const other = winner === right ? left : right;
  return {
    ...winner,
    sourceMessageIds: Array.from(new Set([...winner.sourceMessageIds, ...other.sourceMessageIds])),
    sourceClaimIds: Array.from(new Set([...winner.sourceClaimIds, ...other.sourceClaimIds])),
  };
};

export const normalizeConversationSummaries = (values: readonly unknown[]): ConversationSummaryRecord[] => {
  const records = new Map<string, ConversationSummaryRecord>();
  values.map(normalizeConversationSummary).forEach((item) => {
    if (!item) return;
    const layer=getConversationSummaryLayer(item);
    const meaningKey = [
      item.relationId,
      item.characterId,
      item.userIdentityId,
      item.conversationId || "",
      layer,
      layer==="episode"?`${item.id}:${item.status}`:normalizeSummaryMeaning(item.summary),
    ].join("\u0000");
    const previous = records.get(meaningKey);
    records.set(meaningKey, previous ? layer==="episode"?(item.generatedAt>=previous.generatedAt?item:previous):mergeSummary(previous, item) : item);
  });
  return Array.from(records.values());
};

export const loadConversationSummaries = (): StorageResult<ConversationSummaryRecord[]> => {
  const result = readArray<unknown>(storageKeys.conversationSummaries, []);
  const summaries = normalizeConversationSummaries(result.value);
  if (!summaries.some(summary => summary.id.startsWith("offline-story-summary:"))) return { ...result, value: summaries };
  const raw = readArray<unknown>(storageKeys.characterKnowledgeClaims, []);
  const stories = readOfflineSourceStories() ?? loadOfflineStories([]).value;
  const claims = reconcileOfflineSources(raw.value.map(normalizeKnowledgeClaim).filter((claim): claim is NonNullable<typeof claim> => Boolean(claim)), stories);
  return { ...result, value: summaries.map(summary => {
    const invalid = claims.filter(claim => isExactTruthScope(claim, summary) && summary.sourceClaimIds.includes(claim.id)
      && claim.retractionReason === "offline_source_changed");
    if (!invalid.length || summary.status !== "active") return summary;
    // The handoff uses summaries too. Reproject valid atoms locally so an old
    // cached paragraph cannot reintroduce withdrawn facts into the next prompt.
    const rebuilt = createConversationSummaryRecord({ ...summary, scope: summary,
      claims: claims.filter(claim => !claim.recallDisabled && !claim.supersededById && !claim.validTo) });
    return rebuilt ?? { ...summary, status: "stale" as const };
  }) };
};
export const saveConversationSummaries = (records: readonly ConversationSummaryRecord[]): StorageWriteResult =>
  writeArray(storageKeys.conversationSummaries, pruneConversationSummaries(normalizeConversationSummaries(records), Date.now()));
export const listConversationSummariesByRelation = (
  scope: CharacterTruthScope,
  records: readonly ConversationSummaryRecord[] = loadConversationSummaries().value,
): ConversationSummaryRecord[] => records.filter((record) => isExactTruthScope(record, scope));
export const appendConversationSummaries = (
  current: readonly ConversationSummaryRecord[],
  incoming: readonly ConversationSummaryRecord[],
): ConversationSummaryRecord[] => {
  // Normalize the combined set so both stable-ID retries and historical
  // copies with different IDs go through the same meaning-level merge.
  return normalizeConversationSummaries([...current, ...incoming]);
};
export const removeConversationSummariesByRelations = (
  records: readonly ConversationSummaryRecord[], relationIds: readonly string[],
): ConversationSummaryRecord[] => {
  const removed = new Set(relationIds);
  return records.filter((record) => !removed.has(record.relationId));
};
const removeConversationSummariesForRelations = (relationIds: readonly string[]): StorageWriteResult =>
  saveConversationSummaries(removeConversationSummariesByRelations(loadConversationSummaries().value, relationIds));
export const retractConversationSummariesBySourceMessageIds = (messageIds: readonly string[], scope?: CharacterTruthScope): StorageWriteResult => {
  const removed = new Set(messageIds.filter(Boolean));
  if (removed.size === 0) return { success: true };
  return saveConversationSummaries(loadConversationSummaries().value.map((record) =>
    record.sourceMessageIds.some((sourceMessageId) => removed.has(sourceMessageId))
      && (!scope || isExactTruthScope(record, scope))
      ? { ...record, status: "retracted" as const }
      : record));
};

export const markConversationSummariesStaleBySourceClaimIds = (
  claimIds: readonly string[],
  scope?: CharacterTruthScope,
): StorageWriteResult => {
  const changed = new Set(claimIds.filter(Boolean));
  if (changed.size === 0) return { success: true };
  return saveConversationSummaries(loadConversationSummaries().value.map((record) =>
    record.sourceClaimIds.some((claimId) => changed.has(claimId))
      && (!scope || isExactTruthScope(record, scope))
      && record.status === "active"
      ? { ...record, status: "stale" as const }
      : record));
};

export const conversationSummaryRepository = {
  load: loadConversationSummaries,
  save: saveConversationSummaries,
  listByRelation: listConversationSummariesByRelation,
  append: (record: ConversationSummaryRecord) => saveConversationSummaries(appendConversationSummaries(loadConversationSummaries().value, [record])),
  appendMany: (records: readonly ConversationSummaryRecord[]) => saveConversationSummaries(appendConversationSummaries(loadConversationSummaries().value, records)),
  removeByRelations: removeConversationSummariesForRelations,
  retractBySourceMessageIds: retractConversationSummariesBySourceMessageIds,
  markStaleBySourceClaimIds: markConversationSummariesStaleBySourceClaimIds,
};
