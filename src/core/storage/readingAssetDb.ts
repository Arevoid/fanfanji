import { KeyWriteGuard, expectedValueSnapshot } from "./saveConflictGuard";
import type { ReadingBookAsset, ReadingStore } from "../../domain/reading/types";
import { canWriteMemoryStorage } from "./memoryWriterCoordination";
import { storageKeys } from "./storageKeys";

const DB_NAME = "FanfanjiReadingDB";
const DB_VERSION = 1;
const ASSET_STORE = "assets";
const COVER_DB_NAME = "FanfanjiReadingCoverDB";
const COVER_STORE = "covers";
const METADATA_DB_NAME = "FanfanjiReadingMetadataDB";
const METADATA_STORE = "metadata";
const METADATA_KEY = "reading-store";
/**
 * The metadata store is shared with other modules (character archive, chat
 * messages, moments, settings overlays, semantic index). Only these keys
 * belong to Reading; category deletion must remove exactly them and never
 * clear the whole store.
 */
export const READING_METADATA_KEYS = [METADATA_KEY, "reading-co-reading-store", "reading-co-story-store"] as const;

function isValidAsset(asset: ReadingBookAsset): boolean {
  return typeof asset.assetId === "string" && asset.assetId.length > 0
    && typeof asset.userIdentityId === "string" && asset.userIdentityId.length > 0
    && typeof asset.bookId === "string" && asset.bookId.length > 0
    && typeof asset.contentHash === "string" && asset.contentHash.length > 0
    && typeof asset.mimeType === "string" && asset.mimeType.length > 0
    && Number.isFinite(asset.byteLength) && asset.byteLength >= 0
    && asset.blob instanceof Blob
    && Number.isFinite(asset.createdAt) && asset.createdAt >= 0;
}

export class ReadingAssetDB {
  private metadataGuard = new KeyWriteGuard();
  private db: IDBDatabase | null = null;
  private coverDb: IDBDatabase | null = null;
  private metadataDb: IDBDatabase | null = null;

  private async init(): Promise<IDBDatabase> {
    if (this.db) return this.db;
    if (typeof indexedDB === "undefined") throw new Error("IndexedDB is unavailable");

    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (callback: () => void) => { if (!settled) { settled = true; globalThis.clearTimeout(timer); callback(); } };
      const timer = globalThis.setTimeout(() => finish(() => reject(new Error("Reading database open timed out"))), 8000);
      // Do not request a version upgrade here. An older tab can otherwise block
      // every正文 operation indefinitely on mobile browsers.
      const request = indexedDB.open(DB_NAME);
      request.onupgradeneeded = () => {
        const database = request.result;
        if (!database.objectStoreNames.contains(ASSET_STORE)) {
          const store = database.createObjectStore(ASSET_STORE, { keyPath: "assetId" });
          store.createIndex("byIdentityAndBook", ["userIdentityId", "bookId"], { unique: false });
        }
      };
      request.onsuccess = () => {
        this.db = request.result;
        this.db.onversionchange = () => {
          this.db?.close();
          this.db = null;
        };
        finish(() => resolve(request.result));
      };
      request.onerror = () => finish(() => reject(request.error));
      request.onblocked = () => finish(() => reject(new Error("Reading database is blocked")));
    });
  }

  private async initCover(): Promise<IDBDatabase> {
    if (this.coverDb) return this.coverDb;
    if (typeof indexedDB === "undefined") throw new Error("IndexedDB is unavailable");
    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (callback: () => void) => { if (!settled) { settled = true; globalThis.clearTimeout(timer); callback(); } };
      const timer = globalThis.setTimeout(() => finish(() => reject(new Error("Reading cover database open timed out"))), 8000);
      const request = indexedDB.open(COVER_DB_NAME, 1);
      request.onupgradeneeded = () => {
        if (!request.result.objectStoreNames.contains(COVER_STORE)) request.result.createObjectStore(COVER_STORE);
      };
      request.onsuccess = () => {
        this.coverDb = request.result;
        this.coverDb.onversionchange = () => { this.coverDb?.close(); this.coverDb = null; };
        finish(() => resolve(request.result));
      };
      request.onerror = () => finish(() => reject(request.error));
      request.onblocked = () => finish(() => reject(new Error("Reading cover database is blocked")));
    });
  }

  private async initMetadata(): Promise<IDBDatabase> {
    if (this.metadataDb) return this.metadataDb;
    if (typeof indexedDB === "undefined") throw new Error("IndexedDB is unavailable");
    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (callback: () => void) => { if (!settled) { settled = true; globalThis.clearTimeout(timer); callback(); } };
      const timer = globalThis.setTimeout(() => finish(() => reject(new Error("Reading metadata database open timed out"))), 8000);
      const request = indexedDB.open(METADATA_DB_NAME, 1);
      request.onupgradeneeded = () => {
        if (!request.result.objectStoreNames.contains(METADATA_STORE)) request.result.createObjectStore(METADATA_STORE);
      };
      request.onsuccess = () => {
        this.metadataDb = request.result;
        this.metadataDb.onversionchange = () => { this.metadataDb?.close(); this.metadataDb = null; };
        finish(() => resolve(request.result));
      };
      request.onerror = () => finish(() => reject(request.error));
      request.onblocked = () => finish(() => reject(new Error("Reading metadata database is blocked")));
    });
  }

  async save(asset: ReadingBookAsset): Promise<void> {
    if (!isValidAsset(asset)) throw new Error("Invalid reading book asset");
    const database = await this.init();
    return new Promise((resolve, reject) => {
      const transaction = database.transaction(ASSET_STORE, "readwrite");
      transaction.objectStore(ASSET_STORE).put(asset);
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error);
    });
  }

  async load(assetId: string, userIdentityId: string, bookId: string): Promise<ReadingBookAsset | null> {
    if (!assetId || !userIdentityId || !bookId) return null;
    const database = await this.init();
    return new Promise((resolve, reject) => {
      const request = database.transaction(ASSET_STORE, "readonly").objectStore(ASSET_STORE).get(assetId);
      request.onsuccess = () => {
        const asset = request.result as ReadingBookAsset | undefined;
        if (!asset || asset.userIdentityId !== userIdentityId || asset.bookId !== bookId) {
          resolve(null);
          return;
        }
        resolve(asset);
      };
      request.onerror = () => reject(request.error);
    });
  }

  async delete(assetId: string, userIdentityId: string, bookId: string): Promise<boolean> {
    const existing = await this.load(assetId, userIdentityId, bookId);
    if (!existing) return false;
    const database = await this.init();
    return new Promise((resolve, reject) => {
      const transaction = database.transaction(ASSET_STORE, "readwrite");
      transaction.objectStore(ASSET_STORE).delete(assetId);
      transaction.oncomplete = () => resolve(true);
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error);
    });
  }

  async clearAll(): Promise<void> {
    const database = await this.init();
    const coverDatabase = await this.initCover();
    const metadataDatabase = await this.initMetadata();
    const clearStore = (target: IDBDatabase, storeName: string) => new Promise<void>((resolve, reject) => {
      const transaction = target.transaction(storeName, "readwrite");
      transaction.objectStore(storeName).clear();
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error);
    });
    const tasks = [clearStore(database, ASSET_STORE), clearStore(coverDatabase, COVER_STORE), clearStore(metadataDatabase, METADATA_STORE)];
    if (database.objectStoreNames.contains(COVER_STORE)) tasks.push(clearStore(database, COVER_STORE));
    await Promise.all(tasks);
  }

  /**
   * Deletes only Reading-owned data: book assets, covers, and the Reading
   * metadata keys. The shared metadata store keeps every other module's
   * records (characters, messages, moments, settings, semantic index).
   * clearAll() above remains for whole-app clearing only.
   */
  async clearReadingData(): Promise<void> {
    const database = await this.init();
    const coverDatabase = await this.initCover();
    const clearStore = (target: IDBDatabase, storeName: string) => new Promise<void>((resolve, reject) => {
      const transaction = target.transaction(storeName, "readwrite");
      transaction.objectStore(storeName).clear();
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error);
    });
    const tasks = [clearStore(database, ASSET_STORE), clearStore(coverDatabase, COVER_STORE)];
    if (database.objectStoreNames.contains(COVER_STORE)) tasks.push(clearStore(database, COVER_STORE));
    await Promise.all(tasks);
    for (const key of READING_METADATA_KEYS) await this.deleteMetadataValue(key);
  }

  async listAssets(): Promise<ReadingBookAsset[]> {
    const database = await this.init();
    const records = await new Promise<ReadingBookAsset[]>((resolve, reject) => {
      const request = database.transaction(ASSET_STORE, "readonly").objectStore(ASSET_STORE).getAll();
      request.onsuccess = () => resolve((request.result || []) as ReadingBookAsset[]);
      request.onerror = () => reject(request.error);
    });
    return records.filter((asset) => asset && isValidAsset(asset));
  }

  async listCovers(): Promise<Array<{ id: string; blob: Blob }>> {
    const collect = (database: IDBDatabase, storeName: string) => new Promise<Array<{ id: string; blob: Blob }>>((resolve, reject) => {
      const result: Array<{ id: string; blob: Blob }> = [];
      const request = database.transaction(storeName, "readonly").objectStore(storeName).openCursor();
      request.onsuccess = () => {
        const cursor = request.result;
        if (!cursor) { resolve(result); return; }
        if (typeof cursor.key === "string" && cursor.value instanceof Blob) result.push({ id: cursor.key, blob: cursor.value });
        cursor.continue();
      };
      request.onerror = () => reject(request.error);
    });
    const covers = await collect(await this.initCover(), COVER_STORE);
    const seen = new Set(covers.map((cover) => cover.id));
    const legacyDatabase = await this.init();
    if (legacyDatabase.objectStoreNames.contains(COVER_STORE)) {
      for (const cover of await collect(legacyDatabase, COVER_STORE)) {
        if (!seen.has(cover.id)) covers.push(cover);
      }
    }
    return covers;
  }

  /** Clears book assets and covers only; shared metadata is untouched.
   * Backup media restore uses this before writing restored assets. */
  async clearBookAssets(): Promise<void> {
    const database = await this.init();
    const coverDatabase = await this.initCover();
    const clearStore = (target: IDBDatabase, storeName: string) => new Promise<void>((resolve, reject) => {
      const transaction = target.transaction(storeName, "readwrite");
      transaction.objectStore(storeName).clear();
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error);
    });
    const tasks = [clearStore(database, ASSET_STORE), clearStore(coverDatabase, COVER_STORE)];
    if (database.objectStoreNames.contains(COVER_STORE)) tasks.push(clearStore(database, COVER_STORE));
    await Promise.all(tasks);
  }

  async saveMetadata(store: ReadingStore): Promise<void> {
    return this.saveMetadataValue(METADATA_KEY, store);
  }

  async saveMetadataValue<T>(key: string, value: T): Promise<void> {
    if (!key) throw new Error("Reading metadata key is required");
    const database = await this.initMetadata();
    if (key === "messages-v4" && !canWriteMemoryStorage(storageKeys.messages)) throw new Error("聊天存储只读，请刷新页面后重试");
    return new Promise((resolve, reject) => {
      const transaction = database.transaction(METADATA_STORE, "readwrite");
      this.metadataGuard.protect(transaction,METADATA_STORE,key);
      transaction.objectStore(METADATA_STORE).put(value, key);
      this.metadataGuard.captureAfter(transaction,METADATA_STORE,key,expectedValueSnapshot(value));
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error);
    });
  }

  async loadMetadata(): Promise<ReadingStore | null> {
    return this.loadMetadataValue<ReadingStore>(METADATA_KEY);
  }

  async loadMetadataValue<T>(key: string): Promise<T | null> {
    if (!key) return null;
    const database = await this.initMetadata();
    return new Promise((resolve, reject) => {
      const tx = database.transaction(METADATA_STORE, "readonly");
      const request = tx.objectStore(METADATA_STORE).get(key);
      request.onsuccess = () => { this.metadataGuard.capture(key,request.result); resolve(request.result && typeof request.result === "object" ? request.result as T : null); };
      request.onerror = () => reject(request.error);
    });
  }

  async deleteMetadataValue(key: string): Promise<void> {
    if (!key) return;
    const database = await this.initMetadata();
    return new Promise((resolve, reject) => {
      const transaction = database.transaction(METADATA_STORE, "readwrite");
      this.metadataGuard.protect(transaction,METADATA_STORE,key);
      transaction.objectStore(METADATA_STORE).delete(key);
      this.metadataGuard.captureAfter(transaction,METADATA_STORE,key,"undefined");
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error);
    });
  }

  async deleteMetadataMatching(matches: (key: string) => boolean): Promise<number> {
    const database=await this.initMetadata();
    return new Promise((resolve,reject)=>{
      const transaction=database.transaction(METADATA_STORE,"readwrite");let deleted=0;
      const request=transaction.objectStore(METADATA_STORE).openCursor();
      request.onsuccess=()=>{const cursor=request.result;if(!cursor)return;
        try{if(typeof cursor.key==="string"&&matches(cursor.key)){cursor.delete();deleted++;}cursor.continue();}
        catch(error){transaction.abort();reject(error);}};
      transaction.oncomplete=()=>resolve(deleted);transaction.onerror=()=>reject(transaction.error);transaction.onabort=()=>reject(transaction.error);
    });
  }

  async saveCover(bookId: string, blob: Blob): Promise<void> {
    if (!bookId || !(blob instanceof Blob) || !blob.type.startsWith("image/")) throw new Error("Invalid reading cover");
    const database = await this.initCover();
    return new Promise((resolve, reject) => {
      const transaction = database.transaction(COVER_STORE, "readwrite");
      transaction.objectStore(COVER_STORE).put(blob, bookId);
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error);
    });
  }

  async loadCover(bookId: string): Promise<Blob | null> {
    if (!bookId) return null;
    const database = await this.initCover();
    const cover = await new Promise<Blob | null>((resolve, reject) => {
      const request = database.transaction(COVER_STORE, "readonly").objectStore(COVER_STORE).get(bookId);
      request.onsuccess = () => resolve(request.result instanceof Blob ? request.result : null);
      request.onerror = () => reject(request.error);
    });
    if (cover) return cover;
    // One deployed build briefly stored covers in the正文 database. Move those
    // blobs lazily so users do not lose a cover after the deadlock fix.
    const legacyDatabase = await this.init();
    if (!legacyDatabase.objectStoreNames.contains(COVER_STORE)) return null;
    const legacy = await new Promise<Blob | null>((resolve, reject) => {
      const request = legacyDatabase.transaction(COVER_STORE, "readonly").objectStore(COVER_STORE).get(bookId);
      request.onsuccess = () => resolve(request.result instanceof Blob ? request.result : null);
      request.onerror = () => reject(request.error);
    });
    if (legacy) await this.saveCover(bookId, legacy);
    return legacy;
  }

  async deleteCover(bookId: string): Promise<void> {
    if (!bookId) return;
    const database = await this.initCover();
    return new Promise((resolve, reject) => {
      const transaction = database.transaction(COVER_STORE, "readwrite");
      transaction.objectStore(COVER_STORE).delete(bookId);
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error);
    });
  }
}

export const readingAssetDb = new ReadingAssetDB();
export {
  ASSET_STORE as READING_ASSET_STORE_NAME,
  DB_NAME as READING_DB_NAME,
  DB_VERSION as READING_DB_VERSION,
  METADATA_DB_NAME as READING_METADATA_DB_NAME,
  METADATA_STORE as READING_METADATA_STORE_NAME,
};
