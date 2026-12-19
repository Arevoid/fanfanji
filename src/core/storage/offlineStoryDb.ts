import { SnapshotWriteGuard, expectedRowsSnapshot } from "./saveConflictGuard";
import type { OfflineStory } from "../../types";
import { canWriteMemoryStorage } from "./memoryWriterCoordination";
import { storageKeys } from "./storageKeys";
import { isOfflineStoryEntryStoreEnabled } from "./contentStorageFlags";
import { offlineStoryEntryDb } from "./offlineStoryEntryDb";
import { enterContentStorageOperation } from "./contentStorageRuntimeLock";

export class OfflineStoryDB {
  private guard = new SnapshotWriteGuard();
  private readonly dbName = "FanfanjiOfflineStoryDB";
  private readonly storeName = "stories";
  private db: IDBDatabase | null = null;
  private writeQueue: Promise<void> = Promise.resolve();

  private useEntryStore(): boolean {
    return typeof indexedDB !== "undefined" && isOfflineStoryEntryStoreEnabled();
  }

  private enqueueWrite(operation: (db: IDBDatabase) => Promise<void>): Promise<void> {
    const next = this.writeQueue.then(async () => {
      const database = await this.init();
      if (!canWriteMemoryStorage(storageKeys.offlineStories)) throw new Error("线下存储只读，请刷新页面后重试");
      return operation(database);
    });
    // Keep the queue usable after a failed write while preserving the error for
    // the caller that initiated this operation.
    this.writeQueue = next.catch(() => undefined);
    return next;
  }

  private async init(): Promise<IDBDatabase> {
    if (this.db) return this.db;
    if (typeof indexedDB === "undefined") throw new Error("IndexedDB is unavailable");
    return new Promise((resolve, reject) => {
      const request = indexedDB.open(this.dbName, 1);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(this.storeName)) {
          db.createObjectStore(this.storeName, { keyPath: "id" });
        }
      };
      request.onsuccess = () => {
        this.db = request.result;
        this.db.onversionchange = () => {
          this.db?.close();
          this.db = null;
        };
        resolve(request.result);
      };
      request.onerror = () => reject(request.error);
    });
  }

  private async loadLegacyAll(): Promise<OfflineStory[]> {
    const db = await this.init();
    return new Promise((resolve, reject) => {
      const request = db.transaction(this.storeName, "readonly").objectStore(this.storeName).getAll();
      request.onsuccess = () => { const rows = Array.isArray(request.result) ? request.result as OfflineStory[] : []; this.guard.capture(this.storeName,rows); resolve(rows); };
      request.onerror = () => reject(request.error);
    });
  }

  /** Used only by the migration after it has acquired the runtime lock. */
  async loadLegacyCopy(): Promise<OfflineStory[]> {
    return this.loadLegacyAll();
  }

  async loadAll(): Promise<OfflineStory[]> {
    const release = await enterContentStorageOperation();
    try {
      if (this.useEntryStore()) return await offlineStoryEntryDb.loadAll();
      return await this.loadLegacyAll();
    } finally {
      release();
    }
  }

  async save(story: OfflineStory): Promise<void> {
    const release = await enterContentStorageOperation();
    try {
      if (this.useEntryStore()) return await offlineStoryEntryDb.save(story);
      await this.enqueueWrite((db) => new Promise((resolve, reject) => {
        const transaction = db.transaction(this.storeName, "readwrite");
        this.guard.protect(transaction,[this.storeName]);
        transaction.objectStore(this.storeName).put(story);
        this.guard.captureAfter(transaction,[this.storeName]);
        transaction.oncomplete = () => resolve();
        transaction.onerror = () => reject(transaction.error);
        transaction.onabort = () => reject(transaction.error);
      }));
    } finally {
      release();
    }
  }

  async replaceAll(stories: readonly OfflineStory[]): Promise<void> {
    const release = await enterContentStorageOperation();
    try {
      if (this.useEntryStore()) return await offlineStoryEntryDb.replaceAll(stories);
      await this.enqueueWrite((db) => new Promise((resolve, reject) => {
        const transaction = db.transaction(this.storeName, "readwrite");
        this.guard.protect(transaction,[this.storeName]);
        const store = transaction.objectStore(this.storeName);
        store.clear();
        stories.forEach((story) => store.put(story));
        this.guard.captureAfter(transaction,[this.storeName],
          { [this.storeName]: expectedRowsSnapshot(stories, (story) => story.id) });
        transaction.oncomplete = () => resolve();
        transaction.onerror = () => reject(transaction.error);
        transaction.onabort = () => reject(transaction.error);
      }));
    } finally {
      release();
    }
  }

  async delete(storyId: string): Promise<void> {
    const release = await enterContentStorageOperation();
    try {
      if (this.useEntryStore()) return await offlineStoryEntryDb.delete(storyId);
      await this.enqueueWrite((db) => new Promise((resolve, reject) => {
        const transaction = db.transaction(this.storeName, "readwrite");
        this.guard.protect(transaction,[this.storeName]);
        transaction.objectStore(this.storeName).delete(storyId);
        this.guard.captureAfter(transaction,[this.storeName]);
        transaction.oncomplete = () => resolve();
        transaction.onerror = () => reject(transaction.error);
        transaction.onabort = () => reject(transaction.error);
      }));
    } finally {
      release();
    }
  }

  async clearAll(): Promise<void> {
    const release = await enterContentStorageOperation();
    try {
      if (this.useEntryStore()) return await offlineStoryEntryDb.clearAll();
      await this.enqueueWrite((db) => new Promise((resolve, reject) => {
        const transaction = db.transaction(this.storeName, "readwrite");
        this.guard.protect(transaction,[this.storeName]);
        transaction.objectStore(this.storeName).clear();
        this.guard.captureAfter(transaction,[this.storeName],{ [this.storeName]: "[]" });
        transaction.oncomplete = () => resolve();
        transaction.onerror = () => reject(transaction.error);
        transaction.onabort = () => reject(transaction.error);
      }));
    } finally {
      release();
    }
  }

  /** Clears only the retained legacy copy; the migrated entry store is never touched. */
  async clearLegacyCopy(): Promise<void> {
    const release = await enterContentStorageOperation();
    try {
      await this.enqueueWrite((db) => new Promise((resolve, reject) => {
        const transaction = db.transaction(this.storeName, "readwrite");
        this.guard.protect(transaction,[this.storeName]);
        transaction.objectStore(this.storeName).clear();
        this.guard.captureAfter(transaction,[this.storeName],{ [this.storeName]: "[]" });
        transaction.oncomplete = () => resolve();
        transaction.onerror = () => reject(transaction.error);
        transaction.onabort = () => reject(transaction.error);
      }));
    } finally {
      release();
    }
  }
}

export const offlineStoryDb = new OfflineStoryDB();
