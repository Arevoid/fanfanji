import { notifyStorageWriteFailure } from "./storageDurability";

/** Compare the loaded snapshot inside the same transaction that writes it.
 * IndexedDB serializes overlapping readwrite transactions across windows.
 * No wall clock, lease, heartbeat or page-wide write ownership is involved. */
export function reportSaveConflict(key: string): void {
  notifyStorageWriteFailure(key, "conflict", "save-conflict");
}

/** IndexedDB returns rows in key order; string keys compare by code unit. */
export const compareIdbStringKeys = (left: string, right: string): number =>
  left < right ? -1 : left > right ? 1 : 0;

/**
 * Pre-serializes the rows a full-store write will leave behind, in IndexedDB
 * key order, so captureAfter can adopt it as the next baseline instead of
 * reading the whole store back. Duplicate keys keep the last row, matching
 * put() overwrite semantics. Returns undefined when the rows are not
 * JSON-serializable; callers then fall back to the read-back capture.
 */
export function expectedRowsSnapshot<T>(rows: readonly T[], keyOf: (row: T) => string): string | undefined {
  try {
    const byKey = new Map<string, T>();
    for (const row of rows) byKey.set(keyOf(row), row);
    const ordered = [...byKey.entries()].sort(([left], [right]) => compareIdbStringKeys(left, right)).map(([, row]) => row);
    return JSON.stringify(ordered);
  } catch {
    return undefined;
  }
}

/** Same as expectedRowsSnapshot for a single out-of-line keyed value. */
export function expectedValueSnapshot(value: unknown): string | undefined {
  try {
    return JSON.stringify(value) ?? "undefined";
  } catch {
    return undefined;
  }
}

export class SnapshotWriteGuard {
  private snapshots = new Map<string, string>();
  // Do not let an incidental background read authorize stale UI state. Only
  // this page's own durable writes advance its original save baseline.
  capture(store: string, rows: unknown[]): void { if (!this.snapshots.has(store)) this.snapshots.set(store, JSON.stringify(rows)); }
  protect(tx: IDBTransaction, stores: string[]): void {
    const before = new Map(this.snapshots);
    for (const name of stores) {
      const read = tx.objectStore(name).getAll();
      read.onsuccess = () => {
        const current = JSON.stringify(read.result);
        if (before.has(name) ? before.get(name) !== current : read.result.length > 0) {
          reportSaveConflict(name); tx.abort(); return;
        }
      };
    }
  }
  /** Call after the final business writes have been queued, including writes
   * queued from request callbacks. Capture only on durable transaction success.
   * Stores with a pre-serialized expected snapshot (see expectedRowsSnapshot)
   * skip the read-back; partial writes without one keep it. The expected
   * snapshot is adopted only when the transaction completes, so a conflict
   * abort leaves the previous baseline untouched. */
  captureAfter(tx: IDBTransaction, stores: string[], expected?: Readonly<Record<string, string | undefined>>): void {
    const after = new Map<string, string>();
    for (const name of stores) {
      const snapshot = expected?.[name];
      if (snapshot !== undefined) { after.set(name, snapshot); continue; }
      const read = tx.objectStore(name).getAll();
      read.onsuccess = () => after.set(name, JSON.stringify(read.result));
    }
    tx.addEventListener("complete", () => { for (const [name, raw] of after) this.snapshots.set(name, raw); });
  }
}

/** Out-of-line keyed stores must compare key + value, not just getAll values. */
export class KeyWriteGuard {
  private snapshots = new Map<string,string>();
  capture(key:string,value:unknown): void {
    if (!this.snapshots.has(key)) this.snapshots.set(key,JSON.stringify(value) ?? "undefined");
  }
  protect(tx:IDBTransaction,store:string,key:string): void {
    const expected = this.snapshots.get(key) ?? "undefined";
    const read = tx.objectStore(store).get(key);
    read.onsuccess = () => {
      if ((JSON.stringify(read.result) ?? "undefined") !== expected) { reportSaveConflict(key); tx.abort(); }
    };
  }
  /** expectedSnapshot is the pre-serialized value this transaction writes
   * (see expectedValueSnapshot; "undefined" for a delete). Without it the
   * value is read back inside the transaction as before. */
  captureAfter(tx:IDBTransaction,store:string,key:string,expectedSnapshot?:string): void {
    if (expectedSnapshot !== undefined) {
      tx.addEventListener("complete",()=>this.snapshots.set(key,expectedSnapshot));
      return;
    }
    let next = "undefined";
    const read = tx.objectStore(store).get(key);
    read.onsuccess = () => {next = JSON.stringify(read.result) ?? "undefined";};
    tx.addEventListener("complete",()=>this.snapshots.set(key,next));
  }
}
