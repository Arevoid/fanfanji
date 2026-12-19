import type { StorageErrorKind } from "./storageTypes";

/**
 * Shared durability plumbing for asynchronous persistence: one failure event
 * (rendered as a banner by App) and one registry of flush callbacks that run
 * when the page is hidden or unloaded, so queued writes get a last chance to
 * land instead of being silently dropped with the page.
 */
export const STORAGE_WRITE_FAILURE_EVENT = "fanfanji-storage-write-failed";

export function notifyStorageWriteFailure(
  key: string,
  error: StorageErrorKind | undefined,
  source?: string,
): void {
  if (typeof window === "undefined" || typeof window.dispatchEvent !== "function" || typeof CustomEvent === "undefined") return;
  window.dispatchEvent(new CustomEvent(STORAGE_WRITE_FAILURE_EVENT, { detail: { key, error, source } }));
}

/** Maps an IndexedDB/storage rejection onto the banner's error vocabulary. */
export function storageWriteErrorKind(error: unknown): StorageErrorKind {
  const name = error && typeof error === "object" ? String((error as { name?: unknown }).name || "") : "";
  if (name === "QuotaExceededError" || name === "NS_ERROR_DOM_QUOTA_REACHED") return "quota";
  if (error instanceof Error && /unavailable|disabled/i.test(error.message)) return "unavailable";
  return "write";
}

type StorageFlush = () => Promise<unknown>;

const pendingFlushes = new Set<StorageFlush>();
let hideFlushInstalled = false;

/**
 * Registers an idempotent flush for writes that may still be queued or
 * retained after a failure. Flush implementations must be cheap no-ops when
 * nothing is pending and must surface their own failures (banner event);
 * rejections are swallowed here so one store cannot block the others.
 * Registering the same function twice is a no-op.
 */
export function registerPendingStorageFlush(flush: StorageFlush): void {
  pendingFlushes.add(flush);
  installStorageFlushOnHide();
}

/** Runs every registered flush; exported for explicit callers and tests. */
export async function flushPendingStorageWrites(): Promise<void> {
  await Promise.allSettled([...pendingFlushes].map((flush) => flush()));
}

function installStorageFlushOnHide(): void {
  if (hideFlushInstalled) return;
  if (typeof window === "undefined" || typeof window.addEventListener !== "function") return;
  hideFlushInstalled = true;
  const flushOnHide = () => { void flushPendingStorageWrites(); };
  window.addEventListener("pagehide", flushOnHide);
  if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "hidden") flushOnHide();
    });
  }
}
