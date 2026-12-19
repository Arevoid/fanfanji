import {
  notifyStorageWriteFailure,
  registerPendingStorageFlush,
  storageWriteErrorKind,
} from "./storageDurability";

export interface LatestSnapshotWriterOptions {
  /** Storage key named in the failure banner; omit for silent writers. */
  key?: string;
  /** Diagnostic source for the failure banner (e.g. "indexeddb"). */
  source?: string;
  /** Set false when the caller reports failures itself (e.g. a fallback store). */
  notifyOnFailure?: boolean;
  /** Set false when the caller registers its own page-hide flush. */
  flushOnHide?: boolean;
}

/**
 * Serializes persistence while coalescing updates that arrive during an
 * in-flight write. Only the newest snapshot is needed because each snapshot
 * represents the complete state of one repository.
 *
 * A failed snapshot is retained, not dropped: the failure is reported through
 * the shared storage-write banner, flush() retries the retained snapshot
 * once, and a newer enqueue supersedes it. Writers also register a page-hide
 * flush so a queued or retained snapshot gets a last persistence attempt when
 * the page is hidden or closed.
 */
export function createLatestSnapshotWriter<T>(
  clone: (value: T) => T,
  persist: (value: T) => Promise<void>,
  options?: LatestSnapshotWriterOptions,
): {
  enqueue: (value: T) => Promise<void>;
  flush: () => Promise<void>;
  discardRetainedSnapshot: () => void;
} {
  const idle = Promise.resolve();
  let active: Promise<void> = idle;
  let pending: T | null = null;
  let retained: T | null = null;
  let lastError: unknown = null;

  const reportFailure = (error: unknown): void => {
    if (!options?.key || options.notifyOnFailure === false) return;
    // A save-conflict abort already dispatched its own, more specific banner
    // from the write guard; do not overwrite it with a generic failure.
    if (error && typeof error === "object" && (error as { name?: unknown }).name === "AbortError") return;
    notifyStorageWriteFailure(options.key, storageWriteErrorKind(error), options.source);
  };

  const enqueue = (value: T): Promise<void> => {
    // A new snapshot is an explicit recovery attempt after a previous write
    // failure and supersedes any retained failed snapshot. Keep the failure
    // observable until flush() reports it, but do not poison later writes.
    lastError = null;
    retained = null;
    pending = clone(value);
    if (active !== idle) return active;

    active = (async () => {
      while (pending !== null) {
        const snapshot = pending;
        pending = null;
        try {
          await persist(snapshot);
          lastError = null;
          retained = null;
        } catch (error) {
          lastError = error;
          // A newer complete snapshot supersedes the failed one. Persist it
          // before surfacing the error so a transient failure cannot discard
          // the latest state queued while the previous write was in flight.
          if (pending === null) {
            retained = snapshot;
            reportFailure(error);
            throw error;
          }
        }
      }
    })().catch((error) => {
      lastError = error;
      throw error;
    }).finally(() => {
      active = idle;
    });
    return active;
  };

  const flush = async (): Promise<void> => {
    // A caller may enqueue another snapshot while the current transaction is
    // settling. Keep observing the active promise until the writer is truly
    // idle so the completion boundary covers every snapshot queued before the
    // caller resumes. A retained failed snapshot is retried once per flush.
    let retriedRetained = false;
    for (;;) {
      try {
        while (active !== idle) await active;
      } catch {
        // The failure is retained below; decide retry vs. report there.
      }
      if (active !== idle) continue;
      if (retained === null) {
        if (lastError !== null) {
          const error = lastError;
          lastError = null;
          throw error;
        }
        return;
      }
      if (retriedRetained) throw lastError;
      retriedRetained = true;
      const snapshot = retained;
      retained = null;
      void enqueue(snapshot).catch(() => undefined);
    }
  };

  /** Drops a retained failed snapshot the caller has deliberately rolled back. */
  const discardRetainedSnapshot = (): void => {
    retained = null;
    lastError = null;
  };

  if (options?.flushOnHide !== false) registerPendingStorageFlush(flush);

  return { enqueue, flush, discardRetainedSnapshot };
}
