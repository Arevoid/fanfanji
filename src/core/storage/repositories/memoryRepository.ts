import type { MemoryItem, MemoryVaultSettings } from "../../../types";
export { confirmMemoryPersistence } from "../memoryStoreTransaction";
import { storageKeys } from "../storageKeys";
import { readArray, readObject, writeArray } from "./repositoryUtils";
import { writeJson } from "../storageAdapter";
import type { StorageResult, StorageWriteResult } from "../storageTypes";
import { decompressMemoryContent, compressMemoriesForStorage, MEMORY_COMPRESSION_PREFIX, type MemoryCompressionResult } from "../memoryCompression";

export const loadMemories = (fallback: MemoryItem[]): StorageResult<MemoryItem[]> => {
  const result = readArray<MemoryItem>(storageKeys.memoryVaultItems, fallback);
  return {
    ...result,
    value: result.value.map((memory) => ({
      ...memory,
      content: typeof memory.content === "string" ? decompressMemoryContent(memory.content) : memory.content,
    })),
  };
};
/** Legacy MemoryItem rows share the canonical per-character soft cap. */
export const MEMORY_ITEMS_PER_CHARACTER_LIMIT = 2000;
export function pruneMemoryItems(memories: readonly MemoryItem[]): MemoryItem[] {
  const seen = new Set<string>();
  const deduped = memories.filter((memory) => {
    if (!memory || typeof memory.id !== "string" || seen.has(memory.id)) return false;
    seen.add(memory.id);
    return true;
  });
  const byCharacter = new Map<string, MemoryItem[]>();
  for (const memory of deduped) {
    const rows = byCharacter.get(memory.characterId) || [];
    rows.push(memory);
    byCharacter.set(memory.characterId, rows);
  }
  const evicted = new Set<MemoryItem>();
  for (const rows of byCharacter.values()) {
    let excess = rows.length - MEMORY_ITEMS_PER_CHARACTER_LIMIT;
    if (excess <= 0) continue;
    const candidates = rows.filter((memory) => !memory.isManual)
      .sort((left, right) => (left.importance ?? 5) - (right.importance ?? 5)
        || left.timestamp - right.timestamp || left.id.localeCompare(right.id));
    for (const candidate of candidates) {
      if (excess <= 0) break;
      evicted.add(candidate);
      excess -= 1;
    }
  }
  return evicted.size ? deduped.filter((memory) => !evicted.has(memory)) : deduped;
}
export const saveMemories = (memories: MemoryItem[]): StorageWriteResult =>
  writeArray(storageKeys.memoryVaultItems, compressMemoriesForStorage(pruneMemoryItems(memories)).records);
export const compressStoredMemories = (now = Date.now()): { result: MemoryCompressionResult; write: StorageWriteResult } => {
  const raw = readArray<MemoryItem>(storageKeys.memoryVaultItems, []);
  const alreadyCompressedIds = new Set(raw.value
    .filter((memory) => typeof memory?.content === "string" && memory.content.startsWith(MEMORY_COMPRESSION_PREFIX))
    .map((memory) => memory.id)
    .filter((id): id is string => typeof id === "string"));
  const loaded = {
    ...raw,
    value: raw.value.map((memory) => ({
      ...memory,
      content: typeof memory.content === "string" ? decompressMemoryContent(memory.content) : memory.content,
    })),
  };
  const prepared = compressMemoriesForStorage(loaded.value, now);
  const result: MemoryCompressionResult = {
    ...prepared.result,
    processed: Math.max(0, prepared.result.processed - alreadyCompressedIds.size),
    compressed: Math.max(0, prepared.result.compressed - alreadyCompressedIds.size),
  };
  const write = result.compressed > 0
    ? writeArray(storageKeys.memoryVaultItems, prepared.records)
    : { success: true as const };
  return { result, write };
};
export const loadMemorySettings = (fallback: MemoryVaultSettings): StorageResult<MemoryVaultSettings> => {
  const read=readObject(storageKeys.memoryVaultSettings, fallback);
  if(read.valid&&read.value.extractModel!=="default-chat-model")
    return {...read,value:{...read.value,legacyExtractModel:read.value.extractModel,extractModel:"default-chat-model"}};
  return read;
};
export const saveMemorySettings = (settings: MemoryVaultSettings): StorageWriteResult => writeJson(storageKeys.memoryVaultSettings, settings);
