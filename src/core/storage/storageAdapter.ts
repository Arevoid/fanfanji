import type { StorageResult, StorageWriteResult } from "./storageTypes";
import * as LZStringModule from "lz-string";
import { canWriteMemoryStorage, usesPerSaveProtection, isProtectedStorageKey } from "./memoryWriterCoordination";
import { localSaveGuard } from "./localSaveGuard";
import { memoryContentStore } from "./memoryContentStore";
import { isMemoryContentKey } from "./memoryContentKeys";
import { notifyStorageWriteFailure, STORAGE_WRITE_FAILURE_EVENT } from "./storageDurability";

export { STORAGE_WRITE_FAILURE_EVENT };

const LZString = ((LZStringModule as typeof LZStringModule & { default?: typeof LZStringModule }).default ?? LZStringModule) as typeof import("lz-string");
const COMPRESSED_SETTINGS_PREFIX = "lz-settings-v1:";

export interface StorageWriteOptions {
  /** Runtime/cache writes can opt out of the user-data warning banner. */
  notifyOnFailure?: boolean;
  /** Optional diagnostic source for consumers that record non-blocking failures. */
  source?: string;
}

function notifyJsonWriteFailure(key: string, error: StorageWriteResult["error"], options?: StorageWriteOptions): void {
  if (options?.notifyOnFailure === false) return;
  notifyStorageWriteFailure(key, error, options?.source);
}

/**
 * Synchronous acceptance is not durability: staged writes (memory IndexedDB,
 * per-save guard) confirm later through `durable`. Report both the immediate
 * and the asynchronous failure through the banner so no caller can silently
 * drop a failed save by ignoring the result.
 */
function trackWriteResult(key: string, result: StorageWriteResult, options?: StorageWriteOptions): StorageWriteResult {
  if (!result.success) notifyJsonWriteFailure(key, result.error, options);
  if (result.durable) void result.durable.then(saved => { if (!saved.success) notifyJsonWriteFailure(key, saved.error, options); });
  return result;
}

/** Decodes the versioned compact representation of the settings JSON. */
export function decodeJsonStorageText(key: string, text: string): string {
  if (key !== "phone_settings" || !text.startsWith(COMPRESSED_SETTINGS_PREFIX)) return text;
  const decoded = LZString.decompressFromUTF16(text.slice(COMPRESSED_SETTINGS_PREFIX.length));
  if (!decoded) throw new Error("Stored settings could not be decompressed");
  return decoded;
}

/** Encodes settings compactly while retaining legacy plain-JSON compatibility. */
export function encodeJsonStorageText(key: string, serialized: string): string {
  if (key !== "phone_settings") return serialized;
  const compressed = LZString.compressToUTF16(serialized);
  return compressed && compressed.length + COMPRESSED_SETTINGS_PREFIX.length < serialized.length
    ? `${COMPRESSED_SETTINGS_PREFIX}${compressed}`
    : serialized;
}

function isQuotaExceededError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const candidate = error as { name?: unknown; code?: unknown };
  return candidate.name === "QuotaExceededError"
    || candidate.name === "NS_ERROR_DOM_QUOTA_REACHED"
    || candidate.code === 22
    || candidate.code === 1014;
}

/**
 * The single entry point for direct localStorage access. Callers that need
 * the raw Storage object (backup enumeration, full clear, injected-storage
 * loaders) go through here instead of touching window.localStorage.
 */
export function getLocalStorage(): Storage | null {
  if (typeof window === "undefined") return null;

  try {
    return window.localStorage ?? null;
  } catch (error) {
    console.warn("[storage] localStorage is unavailable.", error);
    return null;
  }
}

export function hasLocalStorage(): boolean {
  const storage = getLocalStorage();
  return storage !== null && typeof storage.getItem === "function";
}

export function listLocalStorageKeys(): string[] {
  const storage = getLocalStorage();
  if (!storage) return [];
  const keys: string[] = [];
  for (let index = 0; index < storage.length; index += 1) {
    const key = storage.key(index);
    if (key !== null) keys.push(key);
  }
  return keys;
}

export function readString(key: string): StorageResult<string | null> {
  if (memoryContentStore.active && isMemoryContentKey(key)) return memoryContentStore.read(key);
  const storage = getLocalStorage();
  if (!storage) return { value: null, found: false, valid: false, error: "unavailable" };

  try {
    const value = usesPerSaveProtection() && isProtectedStorageKey(key) ? localSaveGuard.read(storage,key) : storage.getItem(key);
    return { value, found: value !== null, valid: true };
  } catch (error) {
    console.warn(`[storage] Failed to read "${key}".`, error);
    return { value: null, found: false, valid: false, error: "read" };
  }
}

export function readJson<T>(key: string, fallback: T): StorageResult<T> {
  const result = readString(key);
  if (!result.valid || !result.found || result.value === null) {
    return { value: fallback, found: result.found, valid: result.valid, error: result.error };
  }

  try {
    return { value: JSON.parse(decodeJsonStorageText(key, result.value)) as T, found: true, valid: true };
  } catch (error) {
    console.warn(`[storage] Invalid JSON in "${key}". The original value was left untouched.`, error);
    return { value: fallback, found: true, valid: false, error: "parse" };
  }
}

export function writeString(key: string, value: string, options?: StorageWriteOptions): StorageWriteResult {
  const routedOptions = memoryContentStore.active && isMemoryContentKey(key) ? { ...options, source: "memory-indexeddb" } : options;
  if (!canWriteMemoryStorage(key)) return trackWriteResult(key, { success: false, error: "verification" }, routedOptions);
  if (memoryContentStore.active && isMemoryContentKey(key)) return trackWriteResult(key, memoryContentStore.stage({ [key]: value }), routedOptions);
  const storage = getLocalStorage();
  if (storage && usesPerSaveProtection() && isProtectedStorageKey(key))
    return trackWriteResult(key, localSaveGuard.stage(storage,key,value,() => writeStringUnchecked(key,value)), routedOptions);
  return trackWriteResult(key, writeStringUnchecked(key,value), routedOptions);
}
function writeStringUnchecked(key: string, value: string): StorageWriteResult {
  const storage = getLocalStorage();
  if (!storage) return { success: false, error: "unavailable" };
  if (typeof value !== "string") {
    console.warn(`[storage] Refused to write a non-string value to "${key}".`);
    return { success: false, error: "validation" };
  }

  let previousValue: string | null;
  try {
    previousValue = storage.getItem(key);
  } catch (error) {
    console.warn(`[storage] Failed to inspect "${key}" before writing. The value was not changed.`, error);
    return { success: false, error: "read" };
  }

  if (previousValue === value) return { success: true };

  const rollback = (): boolean => {
    try {
      if (previousValue === null) storage.removeItem(key);
      else storage.setItem(key, previousValue);
      return storage.getItem(key) === previousValue;
    } catch (rollbackError) {
      console.error(`[storage] Failed to roll back "${key}" after an unsuccessful write.`, rollbackError);
      return false;
    }
  };

  try {
    storage.setItem(key, value);
  } catch (error) {
    console.warn(`[storage] Failed to write "${key}".`, error);
    let unchanged = false;
    try {
      unchanged = storage.getItem(key) === previousValue;
    } catch (readError) {
      console.warn(`[storage] Failed to inspect "${key}" after the write error.`, readError);
    }
    if (!unchanged && !rollback()) {
      return { success: false, error: "rollback" };
    }
    return { success: false, error: isQuotaExceededError(error) ? "quota" : "write" };
  }

  try {
    if (storage.getItem(key) === value) return { success: true };
  } catch (error) {
    console.warn(`[storage] Failed to verify "${key}" after writing.`, error);
  }

  console.warn(`[storage] Write verification failed for "${key}". Restoring the previous value.`);
  if (!rollback()) {
    return { success: false, error: "rollback" };
  }
  return { success: false, error: "verification" };
}

export function writeJson<T>(key: string, value: T, options?: StorageWriteOptions): StorageWriteResult {
  const routedOptions = memoryContentStore.active && isMemoryContentKey(key) ? { ...options, source: "memory-indexeddb" } : options;
  try {
    const serialized = JSON.stringify(value);
    if (serialized === undefined) {
      console.warn(`[storage] Refused to write non-serializable JSON to "${key}".`);
      return { success: false, error: "serialize" };
    }
    JSON.parse(serialized);
    return writeString(key, encodeJsonStorageText(key, serialized), routedOptions);
  } catch (error) {
    console.warn(`[storage] Failed to serialize "${key}".`, error);
    notifyJsonWriteFailure(key, "serialize", routedOptions);
    return { success: false, error: "serialize" };
  }
}

export function remove(key: string, options?: StorageWriteOptions): StorageWriteResult {
  const routedOptions = memoryContentStore.active && isMemoryContentKey(key) ? { ...options, source: "memory-indexeddb" } : options;
  if (!canWriteMemoryStorage(key)) return trackWriteResult(key, { success: false, error: "verification" }, routedOptions);
  if (memoryContentStore.active && isMemoryContentKey(key)) return trackWriteResult(key, memoryContentStore.stage({ [key]: null }), routedOptions);
  const storage = getLocalStorage();
  if (storage && usesPerSaveProtection() && isProtectedStorageKey(key))
    return trackWriteResult(key, localSaveGuard.stage(storage,key,null,() => removeUnchecked(key)), routedOptions);
  return trackWriteResult(key, removeUnchecked(key), routedOptions);
}
function removeUnchecked(key: string): StorageWriteResult {
  const storage = getLocalStorage();
  if (!storage) return { success: false, error: "unavailable" };

  let previousValue: string | null;
  try {
    previousValue = storage.getItem(key);
  } catch (error) {
    console.warn(`[storage] Failed to inspect "${key}" before removal. The value was not changed.`, error);
    return { success: false, error: "read" };
  }

  try {
    storage.removeItem(key);
  } catch (error) {
    console.warn(`[storage] Failed to remove "${key}".`, error);
    try {
      if (storage.getItem(key) !== previousValue && previousValue !== null) {
        storage.setItem(key, previousValue);
      }
    } catch (rollbackError) {
      console.error(`[storage] Failed to roll back removal of "${key}".`, rollbackError);
      return { success: false, error: "rollback" };
    }
    return { success: false, error: "remove" };
  }

  try {
    if (storage.getItem(key) === null) return { success: true };
  } catch (error) {
    console.warn(`[storage] Failed to verify removal of "${key}".`, error);
  }
  if (previousValue !== null) {
    try {
      storage.setItem(key, previousValue);
      if (storage.getItem(key) !== previousValue) return { success: false, error: "rollback" };
    } catch (rollbackError) {
      console.error(`[storage] Failed to restore "${key}" after removal verification failed.`, rollbackError);
      return { success: false, error: "rollback" };
    }
  }
  return { success: false, error: "verification" };
}

export function exists(key: string): boolean {
  return readString(key).found;
}
