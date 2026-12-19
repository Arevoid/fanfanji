import { getLocalStorage } from "../../core/storage/storageAdapter";
import { audioDb } from "../../core/storage/audioDb";
import { imageAssetDb } from "../../core/storage/imageAssetDb";
import { stickerDb } from "../../core/storage/stickerDb";
import { offlineStoryDb } from "../../core/storage/offlineStoryDb";
import { fontAssetDb } from "../../core/storage/fontAssetDb";
import { readingAssetDb } from "../../core/storage/readingAssetDb";
import { cinemaAssetDb } from "../../core/storage/cinemaAssetDb";
import { messageEntryDb } from "../../core/storage/messageEntryDb";
import { isMessageEntryStoreEnabled } from "../../core/storage/contentStorageFlags";
import { characterPhoneDb } from "../../core/storage/characterPhoneDb";
import { innerVoiceDb } from "../../core/storage/innerVoiceDb";
import { flushInnerVoiceRepository } from "../../core/storage/repositories/innerVoiceRepository";
import { memoryProjectionJobRepository } from "../../core/storage/repositories/memoryProjectionJobRepository";
import { clearTruthVectorIndexRecords } from "../../core/storage/truthVectorIndexDb";

type ClearableStorage = Pick<Storage, "clear">;
type ClearableCacheStorage = Pick<CacheStorage, "keys" | "delete">;

interface ClearApplicationDataDependencies {
  persistentStorage: ClearableStorage;
  sessionStorage?: ClearableStorage;
  cacheStorage?: ClearableCacheStorage;
  binaryStoreClearers: Array<() => Promise<void>>;
}

function getDefaultDependencies(): ClearApplicationDataDependencies {
  return {
    persistentStorage: getLocalStorage()!,
    sessionStorage: window.sessionStorage,
    cacheStorage: typeof caches === "undefined" ? undefined : caches,
    binaryStoreClearers: [
      async () => { if (memoryContentStore.active) {
        const result = memoryContentStore.stage(Object.fromEntries(Object.keys(memoryContentStore.exportSnapshot()).map(key => [key, null])));
        if (!result.success || !(await memoryContentStore.flush()).success) throw new Error("记忆数据库清理失败，已保留原数据");
      } },
      () => audioDb.clearAll(),
      () => imageAssetDb.clearAll(),
      () => stickerDb.clearAll(),
      () => isMessageEntryStoreEnabled() ? messageEntryDb.clearAll() : Promise.resolve(),
      () => offlineStoryDb.clearAll(),
      () => fontAssetDb.clearAll(),
      () => readingAssetDb.clearAll(),
      () => cinemaAssetDb.clearAll(),
      () => characterPhoneDb.clearAll(),
      async () => {
        const flushed = await flushInnerVoiceRepository();
        if (!flushed.success) throw new Error(`无法安全清理心声数据：${flushed.error || "write"}`);
        await innerVoiceDb.clearAll();
      },
      () => clearTruthVectorIndexRecords(),
      () => memoryProjectionJobRepository.clearAll(),
    ],
  };
}

/** Clears every browser persistence layer used by the app. localStorage is cleared last. */
export async function clearApplicationData(
  dependencies: ClearApplicationDataDependencies = getDefaultDependencies(),
): Promise<void> {
  await Promise.all(dependencies.binaryStoreClearers.map((clearStore) => clearStore()));

  if (dependencies.cacheStorage) {
    const cacheNames = await dependencies.cacheStorage.keys();
    await Promise.all(cacheNames.map((cacheName) => dependencies.cacheStorage!.delete(cacheName)));
  }

  dependencies.sessionStorage?.clear();
  dependencies.persistentStorage.clear();
}

import { memoryContentStore } from "../../core/storage/memoryContentStore";
