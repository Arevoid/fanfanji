import { storageKeys } from "./storageKeys";

export const MEMORY_CONTENT_DB_NAME = "FanfanjiMemoryContentDB";
export const LEGACY_MEMORY_TRANSACTION_KEY = "phone_memory_restore_transaction_v1";
const keys = new Set<string>([
  storageKeys.characterKnowledgeClaims, storageKeys.conversationSummaries,
  storageKeys.behaviorCorrections, storageKeys.memoryVaultItems, storageKeys.memoryVaultSettings,
  storageKeys.characterKnowledgeMigrationState, storageKeys.diaryEntries, storageKeys.diaryShares,
  storageKeys.diaryDrafts, storageKeys.diaryTranslations, storageKeys.diaryGenerationTasks,
  storageKeys.groupMemorySync,
  storageKeys.offlineStories,
]);
export function isMemoryContentKey(key: string): boolean {
  return key !== LEGACY_MEMORY_TRANSACTION_KEY && (keys.has(key)
    || key.startsWith("phone_memory_") || key.startsWith("phone_character_memory_")
    || key === "phone_diary_memory_attempts_v1");
}

/**
 * Every canonical memory store key. Deleting the memory book, chat, the
 * archive or offline stories must remove all of these （删除即忘）: leaving
 * claims/summaries/continuity/indexes behind kept deleted content recallable.
 * Semantic-index metadata (`memory-semantic-index.v1:*` in the shared
 * metadata store) and the truth-vector IndexedDB are cleared separately.
 */
export const CANONICAL_MEMORY_STORAGE_KEYS: readonly string[] = [
  storageKeys.characterKnowledgeClaims,
  storageKeys.conversationSummaries,
  storageKeys.behaviorCorrections,
  storageKeys.memoryVaultItems,
  storageKeys.memoryVaultSettings,
  storageKeys.characterKnowledgeMigrationState,
  storageKeys.groupMemorySync,
  "phone_character_memory_continuity_v1",
  "phone_memory_system_v1",
  "phone_memory_continuity_migration_v1",
  "phone_memory_continuity_legacy_snapshot_v1",
  "phone_memory_extraction_tasks_v1",
  "phone_memory_organization_v1",
  "phone_memory_review_actions_v1",
  "phone_memory_read_policy_v1",
  "phone_memory_source_mutation_v1",
  "phone_memory_mentions_v1",
  "phone_memory_semantic_budget_v1",
  "phone_memory_migration_budget_v1",
  "phone_memory_selected_characters_v1",
  "phone_memory_index_cleanup_v1",
  "phone_diary_memory_attempts_v1",
];
export const SEMANTIC_MEMORY_INDEX_METADATA_PREFIX = "memory-semantic-index.v1:";
