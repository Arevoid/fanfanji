import type { CinemaAssetKind } from "../../domain/cinema/types";

const DB_NAME = "FanfanjiCinemaDB";
const DB_VERSION = 1;
const STORE_NAME = "assets";

interface StoredCinemaAsset {
  assetId: string;
  kind: CinemaAssetKind;
  mimeType: string;
  blob: Blob;
  byteLength: number;
  createdAt: number;
}

interface PersistedCinemaAsset extends Omit<StoredCinemaAsset, "blob"> {
  // ArrayBuffer avoids Android/Kiwi IndexedDB implementations that fail when
  // structured-cloning a Blob with "Failed to write blobs (IOError)".
  data?: ArrayBuffer;
  // Kept for compatibility with assets written by older versions.
  blob?: Blob;
}

const getStorageError = (error: unknown, fallback: string) => {
  const name = error instanceof DOMException ? error.name : "";
  if (name === "QuotaExceededError") return "浏览器存储空间不足，无法保存影视文件";
  if (name === "InvalidStateError") return "影视资源数据库已失效，请刷新页面后重试";
  if (error instanceof Error && /failed to write blobs|ioerror/i.test(error.message)) {
    return "当前浏览器不支持直接保存视频文件，请刷新页面或更换 Chrome/Edge 后重试";
  }
  return error instanceof Error && error.message ? error.message : fallback;
};

class CinemaAssetDB {
  private db: IDBDatabase | null = null;

  private async init(): Promise<IDBDatabase> {
    if (this.db) return this.db;
    if (typeof indexedDB === "undefined") throw new Error("IndexedDB 不可用，无法保存影视文件");
    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (callback: () => void) => {
        if (settled) return;
        settled = true;
        globalThis.clearTimeout(timer);
        callback();
      };
      const timer = globalThis.setTimeout(() => finish(() => reject(new Error("影视资源数据库打开超时"))), 8000);
      const request = indexedDB.open(DB_NAME, DB_VERSION);
      request.onupgradeneeded = () => {
        if (!request.result.objectStoreNames.contains(STORE_NAME)) {
          request.result.createObjectStore(STORE_NAME, { keyPath: "assetId" });
        }
      };
      request.onsuccess = () => {
        this.db = request.result;
        this.db.onversionchange = () => {
          this.db?.close();
          this.db = null;
        };
        this.db.onclose = () => { this.db = null; };
        finish(() => resolve(request.result));
      };
      request.onerror = () => finish(() => reject(request.error || new Error("影视资源数据库打开失败")));
      request.onblocked = () => finish(() => reject(new Error("影视资源数据库被其他页面占用")));
    });
  }

  async save(input: { assetId: string; kind: CinemaAssetKind; blob: Blob; createdAt?: number }): Promise<void> {
    if (!input.assetId || !(input.blob instanceof Blob)) throw new Error("影视资源无效");
    try {
      // Android document providers may grant a short-lived read permission.
      // Materialize the File before waiting for IndexedDB to open, otherwise
      // the provider can revoke access and arrayBuffer() reports NotReadableError.
      const data = await input.blob.arrayBuffer();
      const database = await this.init();
      const record: PersistedCinemaAsset = {
        assetId: input.assetId,
        kind: input.kind,
        mimeType: input.blob.type || "application/octet-stream",
        data,
        byteLength: input.blob.size,
        createdAt: Number.isFinite(input.createdAt) ? input.createdAt as number : Date.now(),
      };
      await new Promise<void>((resolve, reject) => {
        const transaction = database.transaction(STORE_NAME, "readwrite");
        transaction.objectStore(STORE_NAME).put(record);
        transaction.oncomplete = () => resolve();
        transaction.onerror = () => reject(transaction.error || new Error("影视资源写入失败"));
        transaction.onabort = () => reject(transaction.error || new Error("影视资源写入中断"));
      });
    } catch (error) {
      throw new Error(getStorageError(error, "影视文件写入失败"));
    }
  }

  async load(assetId: string): Promise<StoredCinemaAsset | null> {
    if (!assetId) return null;
    const database = await this.init();
    return new Promise((resolve, reject) => {
      const request = database.transaction(STORE_NAME, "readonly").objectStore(STORE_NAME).get(assetId);
      request.onsuccess = () => {
        const record = request.result as PersistedCinemaAsset | undefined;
        if (!record || typeof record !== "object") {
          resolve(null);
          return;
        }
        if (record.blob instanceof Blob) {
          resolve(record as StoredCinemaAsset);
          return;
        }
        if (record.data instanceof ArrayBuffer) {
          resolve({ ...record, blob: new Blob([record.data], { type: record.mimeType }) } as StoredCinemaAsset);
          return;
        }
        resolve(null);
      };
      request.onerror = () => reject(getStorageError(request.error, "影视资源读取失败"));
    });
  }

  async listAll(): Promise<StoredCinemaAsset[]> {
    const database = await this.init();
    const records = await new Promise<PersistedCinemaAsset[]>((resolve, reject) => {
      const request = database.transaction(STORE_NAME, "readonly").objectStore(STORE_NAME).getAll();
      request.onsuccess = () => resolve((request.result || []) as PersistedCinemaAsset[]);
      request.onerror = () => reject(getStorageError(request.error, "影视资源读取失败"));
    });
    const assets: StoredCinemaAsset[] = [];
    for (const record of records) {
      if (!record || typeof record !== "object" || !record.assetId) continue;
      if (record.blob instanceof Blob) assets.push(record as StoredCinemaAsset);
      else if (record.data instanceof ArrayBuffer) assets.push({ ...record, blob: new Blob([record.data], { type: record.mimeType }) } as StoredCinemaAsset);
    }
    return assets;
  }

  async delete(assetId: string): Promise<void> {
    if (!assetId) return;
    const database = await this.init();
    await new Promise<void>((resolve, reject) => {
      const transaction = database.transaction(STORE_NAME, "readwrite");
      transaction.objectStore(STORE_NAME).delete(assetId);
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error || new Error("影视资源删除失败"));
      transaction.onabort = () => reject(transaction.error || new Error("影视资源删除中断"));
    });
  }

  async clearAll(): Promise<void> {
    const database = await this.init();
    await new Promise<void>((resolve, reject) => {
      const transaction = database.transaction(STORE_NAME, "readwrite");
      transaction.objectStore(STORE_NAME).clear();
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error || new Error("影视资源清理失败"));
      transaction.onabort = () => reject(transaction.error || new Error("影视资源清理中断"));
    });
  }
}

export const cinemaAssetDb = new CinemaAssetDB();
