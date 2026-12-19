import { readingAssetDb } from "../../core/storage/readingAssetDb";
import { memoryContentStore, applyLegacyMemoryJournal } from "../../core/storage/memoryContentStore";
import { isMemoryContentKey } from "../../core/storage/memoryContentKeys";
import { writeString, remove as removeStoredValue } from "../../core/storage/storageAdapter";
import { missingMemoryBackupKeys } from "../../core/storage/memoryBackupKeys";

export function prepareMemoryBackupEntries(source: Readonly<Record<string, string | null>>): Record<string, string | null> {
  const result: Record<string, string | null> = Object.fromEntries(Object.entries(source).filter(([key]) => isMemoryContentKey(key)));
  if (["phone_character_knowledge_claims", "phone_memory_vault_items", "phone_characters", "phone_characters_v3"].some(key => Object.hasOwn(source, key))) {
    for (const key of Object.keys(memoryBackupSnapshot())) if (!Object.hasOwn(source, key)) result[key] = null;
    for (const key of missingMemoryBackupKeys(source)) if (isMemoryContentKey(key)) result[key] = null;
  }
  const consistent = new Map(Object.entries(result).filter((entry): entry is [string, string] => entry[1] !== null));
  applyLegacyMemoryJournal(consistent, source.phone_memory_restore_transaction_v1 ?? null);
  for (const key of Object.keys(result)) result[key] = consistent.get(key) ?? null;
  for (const [key, value] of consistent) result[key] = value;
  return result;
}

/** Logical backup keys remain compatible with v2/v3 files, regardless of their physical store. */
export function memoryBackupSnapshot(): Record<string, string> { return memoryContentStore.active ? memoryContentStore.exportSnapshot() : {}; }
export { isMemoryContentKey };
export { applyLegacyMemoryJournal };
export async function restoreMemoryBackupEntries(entries: Readonly<Record<string, string | null>>): Promise<StorageWriteResult> {
  if (!memoryContentStore.active) {
    for (const [key, value] of Object.entries(entries)) {
      const result = value === null ? removeStoredValue(key) : writeString(key, value);
      if (!result.success) return result;
    }
    return { success: true };
  }
  const staged = memoryContentStore.stage(entries);
  return staged.success ? memoryContentStore.flush() : staged;
}
export {MEMORY_BACKUP_KEYS} from "../../core/storage/memoryBackupKeys";
import { flushCharacters } from "../../core/storage/repositories/characterRepository";
import { flushMoments, mergeMomentSnapshots } from "../../core/storage/repositories/momentRepository";
import { flushReadingStore } from "../../core/storage/repositories/readingRepository";
import { flushCoReadingStore } from "../../core/storage/repositories/readingCoReadingRepository";
import { flushReadingCoStoryStore } from "../../core/storage/repositories/readingCoStoryRepository";
import { flushMessages } from "../../core/storage/repositories/messageRepository";
import { isMessageEntryStoreEnabled, isOfflineStoryEntryStoreEnabled, enableMessageEntryStore, enableOfflineStoryEntryStore, disableMessageEntryStore, disableOfflineStoryEntryStore } from "../../core/storage/contentStorageFlags";
import { messageEntryDb } from "../../core/storage/messageEntryDb";
import { offlineStoryEntryDb } from "../../core/storage/offlineStoryEntryDb";
import { characterPhoneDb } from "../../core/storage/characterPhoneDb";
import { flushCharacterPhoneRepository } from "../../core/storage/repositories/characterPhoneRepository";
import { SETTINGS_ASSET_OVERLAY_KEY } from "../../core/storage/settingsAssetRepository";
import { SETTINGS_DURABLE_OVERLAY_KEY } from "../../core/storage/repositories/settingsRepository";
import { flushInnerVoiceRepository, loadInnerVoiceRecords, loadInnerVoiceRecordsAsync, saveInnerVoiceRecords } from "../../core/storage/repositories/innerVoiceRepository";
import { storageKeys } from "../../core/storage/storageKeys";
import type { StorageWriteResult } from "../../core/storage/storageTypes";
import type { Moment } from "../../types";
import {
  collectSystemBackupMedia,
  countSystemBackupMedia,
  parseSystemBackupMedia,
  type SystemBackupMedia,
  type SystemBackupMediaProgress,
} from "./systemBackupMedia";

export { restoreSystemBackupMedia, collectSystemBackupMedia, countSystemBackupMedia } from "./systemBackupMedia";
export type { SystemBackupMedia, SystemBackupMediaProgress } from "./systemBackupMedia";

export const SYSTEM_BACKUP_FORMAT = "fanfanji-system-backup" as const;
export const SYSTEM_BACKUP_VERSION = 3 as const;
const SYSTEM_BACKUP_SUPPORTED_VERSIONS = new Set([2, SYSTEM_BACKUP_VERSION]);
export const SYSTEM_BACKUP_JSON_CHUNK_SIZE = 256 * 1024;

/** IndexedDB metadata used by the chat and social modules. Binary assets
 * travel in the envelope's media section on full backups. */
export const SYSTEM_BACKUP_INDEXED_DB_KEYS = [
  "character-archive-v4",
  "moments-v4",
  "messages-v4",
  "reading-store",
  "reading-co-reading-store",
  "reading-co-story-store",
  "character-phone-v1",
  "inner-voice-v1",
  SETTINGS_ASSET_OVERLAY_KEY,
  SETTINGS_DURABLE_OVERLAY_KEY,
] as const;
export const SYSTEM_BACKUP_CONTENT_ENTRY_KEYS = ["message-entry-v1", "offline-story-entry-v1"] as const;

/**
 * Export scope. "full" carries every known module; "light" is limited to
 * its declared scope （聊天、档案馆、世界书、记忆书、日记、线上线下）, so it
 * must not silently include moments, reading, character phones, settings
 * overlays or other IndexedDB modules. Backups written before kinds existed
 * have no kind field and restore with legacy merge semantics.
 */
export type SystemBackupKind = "full" | "light";
export const SYSTEM_BACKUP_LIGHT_INDEXED_DB_KEYS = [
  "character-archive-v4",
  "messages-v4",
  "inner-voice-v1",
] as const;
export const SYSTEM_BACKUP_LIGHT_CONTENT_ENTRY_KEYS = SYSTEM_BACKUP_CONTENT_ENTRY_KEYS;

/**
 * IndexedDB module names used by the short-lived durable-storage migration.
 * They are accepted on import, but are deliberately not exported again.  The
 * current release keeps the original backup names for the inner-voice and
 * asset stores, so importing a backup produced by the migration must map the
 * newer names back to those canonical release keys instead of reporting them
 * as unrelated modules.
 */
const SYSTEM_BACKUP_INDEXED_DB_ALIASES: Readonly<Record<string, string>> = {
  "inner-voice-records-v1": "inner-voice-v1",
};

interface IndexedDbRestoreReport {
  restoredKeys: string[];
  skippedKeys: string[];
}

export class SystemBackupRestoreError extends Error {
  constructor(message: string, public readonly rollbackErrors: string[] = []) {
    super(message);
    this.name = "SystemBackupRestoreError";
  }
}

type SystemBackupLocalStorage = Record<string, string | null>;
type SystemBackupIndexedDb = Record<string, unknown>;

const LEGACY_MESSAGE_STORAGE_KEYS = new Set(["phone_messages", "phone_messages_v3"]);

/**
 * Keeps large content out of LocalStorage during restore when the backup has
 * already supplied the durable entry-store copy. Offline stories always use
 * their durable restore path, including legacy backups, so they are never
 * written back to LocalStorage as a second full copy.
 */
export function filterSystemBackupLocalStorageForRestore(
  entries: readonly [string, string | null][],
  indexedDb: SystemBackupIndexedDb,
): [string, string | null][] {
  const normalizedIndexedDb = normalizeSystemBackupIndexedDb(indexedDb);
  const hasMessageEntryBackup = Array.isArray(normalizedIndexedDb["message-entry-v1"]);
  const hasInnerVoiceBackup = Array.isArray(normalizedIndexedDb["inner-voice-v1"]);
  const hasMomentBackup = Array.isArray(normalizedIndexedDb["moments-v4"]);
  return entries.filter(([key]) => {
    if (key === "phone_offline_stories") return false;
    if (hasMessageEntryBackup && LEGACY_MESSAGE_STORAGE_KEYS.has(key)) return false;
    if (hasInnerVoiceBackup && key === "phone_inner_voice_records") return false;
    if (hasMomentBackup && key === storageKeys.moments) return false;
    return true;
  });
}

export interface SystemBackupEnvelope {
  format: typeof SYSTEM_BACKUP_FORMAT;
  version: typeof SYSTEM_BACKUP_VERSION;
  /** Absent on backups written before export kinds existed. */
  kind?: SystemBackupKind;
  exportedAt: number;
  localStorage: SystemBackupLocalStorage;
  indexedDb: SystemBackupIndexedDb;
  /**
   * Binary asset stores (stickers, images, audio, fonts, cinema, reading
   * books/covers), full backups only. Absent on light backups and on
   * backups written before media was included; restoring those leaves the
   * target device's media untouched.
   */
  media?: SystemBackupMedia;
  /** Optional integrity marker. Legacy v2/v3 backups without it remain valid. */
  checksum?: string;
}

interface SystemBackupInspectionModule {
  key: string;
  kind: "array" | "object" | "null" | "invalid";
  recordCount?: number;
}

interface SystemBackupInspectionReport {
  valid: boolean;
  legacy: boolean;
  kind?: SystemBackupKind;
  version?: number;
  localStorageKeyCount: number;
  mediaEntryCount: number;
  mediaBytes: number;
  modules: SystemBackupInspectionModule[];
  error?: string;
}

/** Splits the already-serialized backup into bounded Blob parts. The file
 * format is unchanged; this only avoids constructing a second giant backing
 * string when the browser creates a download Blob. */
export function splitSystemBackupJson(serialized: string, chunkSize = SYSTEM_BACKUP_JSON_CHUNK_SIZE): string[] {
  if (!Number.isFinite(chunkSize) || chunkSize <= 0) throw new Error("备份分块大小无效");
  const normalizedChunkSize = Math.floor(chunkSize);
  const chunks: string[] = [];
  for (let offset = 0; offset < serialized.length; offset += normalizedChunkSize) {
    chunks.push(serialized.slice(offset, offset + normalizedChunkSize));
  }
  return chunks.length > 0 ? chunks : [""];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

/**
 * Normalizes known module-name aliases without changing the caller's object.
 * An alias is removed only when its payload has the shape expected by the
 * target module; malformed data remains visible to the restore report rather
 * than being silently discarded.
 */
export function normalizeSystemBackupIndexedDb(indexedDb: SystemBackupIndexedDb): SystemBackupIndexedDb {
  const normalized = cloneJson(indexedDb);
  for (const [alias, target] of Object.entries(SYSTEM_BACKUP_INDEXED_DB_ALIASES)) {
    if (!Object.hasOwn(normalized, alias)) continue;
    const value = normalized[alias];
    const valid = target === "inner-voice-v1" ? Array.isArray(value) : value !== undefined;
    if (!valid) continue;
    if (!Object.hasOwn(normalized, target)) {
      normalized[target] = value;
    } else if (target === "inner-voice-v1" && Array.isArray(normalized[target])) {
      // A transitional backup can contain both copies. Keep both here; the
      // inner-voice repository deduplicates by scope and retains the newest
      // record during restore.
      normalized[target] = [
        ...(normalized[target] as unknown[]),
        ...(value as unknown[]),
      ];
    }
    delete normalized[alias];
  }
  return normalized;
}

function* jsonParts(value: unknown, parents = new Set<object>()): Generator<string> {
  if (typeof value === "string") {
    yield '"';
    for (let start = 0; start < value.length;) {
      let end = Math.min(value.length, start + 64 * 1024);
      const last = value.charCodeAt(end - 1), next = value.charCodeAt(end);
      if (last >= 0xd800 && last <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) end++;
      yield JSON.stringify(value.slice(start, end)).slice(1, -1); start = end;
    }
    yield '"'; return;
  }
  if (!value || typeof value !== "object") { yield JSON.stringify(value) ?? "null"; return; }
  if (parents.has(value)) throw new Error("备份内容含循环引用");
  parents.add(value);
  if (Array.isArray(value)) {
    yield "[";
    for (let i = 0; i < value.length; i++) { if (i) yield ","; yield* jsonParts(value[i], parents); }
    yield "]";
  } else {
    yield "{"; let first = true;
    for (const [key, entry] of Object.entries(value)) {
      if (entry === undefined || typeof entry === "function" || typeof entry === "symbol") continue;
      if (!first) yield ","; first = false;
      yield* jsonParts(key, parents); yield ":"; yield* jsonParts(entry, parents);
    }
    yield "}";
  }
  parents.delete(value);
}

/** Existing v3 wire format, emitted in bounded pieces rather than one giant string. */
export function* iterateSystemBackupJson(value: SystemBackupEnvelope): Generator<string> {
  let buffer = "";
  for (const part of jsonParts(value)) {
    buffer += part;
    while (buffer.length >= SYSTEM_BACKUP_JSON_CHUNK_SIZE) {
      let end = SYSTEM_BACKUP_JSON_CHUNK_SIZE;
      const last = buffer.charCodeAt(end - 1), next = buffer.charCodeAt(end);
      // Blob converts each string part separately to Unicode scalar values.
      // Never split a surrogate pair across two parts.
      if (last >= 0xd800 && last <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) end--;
      yield buffer.slice(0, end); buffer = buffer.slice(end);
    }
  }
  if (buffer) yield buffer;
}

export function checksumPayload(value: Pick<SystemBackupEnvelope, "format" | "version" | "kind" | "exportedAt" | "localStorage" | "indexedDb" | "media">): string {
  // Serialize only the signed envelope fields. Callers may pass an envelope
  // that already has a stale `checksum` property while re-signing sanitized data.
  const parts = jsonParts({
    format: value.format,
    version: value.version,
    kind: value.kind,
    exportedAt: value.exportedAt,
    localStorage: value.localStorage,
    indexedDb: value.indexedDb,
    media: value.media,
  });
  let hash = 2166136261;
  for (const part of parts) for (let index = 0; index < part.length; index += 1) {
    hash ^= part.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return `fnv1a-${(hash >>> 0).toString(16).padStart(8, "0")}`;
}

function readLocalStorage(storage: Storage, keys: readonly string[]): SystemBackupLocalStorage {
  const memory = memoryBackupSnapshot();
  return Object.fromEntries(keys.map((key) => [key, isMemoryContentKey(key) && memoryContentStore.active ? memory[key] ?? null : storage.getItem(key)]));
}

function mergeMomentBackupCopies(localStorage: SystemBackupLocalStorage, indexedDb: SystemBackupIndexedDb): void {
  const storedMoments = indexedDb["moments-v4"];
  const legacyRaw = localStorage[storageKeys.moments];
  if (!Array.isArray(storedMoments) || typeof legacyRaw !== "string") return;
  try {
    const legacyMoments: unknown = JSON.parse(legacyRaw);
    if (!Array.isArray(legacyMoments)) return;
    indexedDb["moments-v4"] = mergeMomentSnapshots(storedMoments as Moment[], legacyMoments as Moment[]);
    // The complete merged snapshot now travels through the durable channel.
    localStorage[storageKeys.moments] = null;
  } catch {
    // Preserve an unparsable legacy payload instead of discarding possible recovery data.
  }
}

/**
 * Per-instance user-data keys (desktop widgets, welcome card, offline-session
 * pointers) whose full names embed an id, so they cannot be listed in the
 * static backup allowlist. Full exports scan for these prefixes and restore
 * accepts them; rebuildable caches and transient markers are not listed.
 */
export const SYSTEM_BACKUP_DYNAMIC_KEY_PREFIXES = [
  "phone_character_phone_v2_",
  "album_widget_photos_",
  "calendar_album_",
  "anniversary_",
  "time_widget_",
  "welcome_widget_",
  "offline_mode_active_",
  "offline_story_id_",
  "offline_group_mode_active_",
  "offline_group_story_id_",
] as const;

export function isSystemBackupDynamicKey(key: string): boolean {
  return SYSTEM_BACKUP_DYNAMIC_KEY_PREFIXES.some((prefix) => key.startsWith(prefix));
}

function includeDynamicLocalStorageKeys(storage: Storage, requestedKeys: readonly string[], includeDynamicKeys: boolean, kind: SystemBackupKind = "full"): string[] {
  const keys = new Set(requestedKeys);
  for (let index = 0; index < storage.length; index += 1) {
    const key = storage.key(index);
    if (!key) continue;
    // Character-phone records travel with full exports; the light scope
    // does not include character phones, and the remaining dynamic
    // prefixes are full-backup only.
    if ((kind === "full" && key.startsWith("phone_character_phone_v2_")) || (includeDynamicKeys && isSystemBackupDynamicKey(key))) keys.add(key);
  }
  return [...keys];
}

const CHARACTER_PHONE_INDEXED_DB_KEY = "character-phone-v1";
const INNER_VOICE_INDEXED_DB_KEY = "inner-voice-v1";

type SystemBackupFlushers = readonly (readonly [name: string, flush: () => Promise<StorageWriteResult>])[];

const DEFAULT_SYSTEM_BACKUP_FLUSHERS: SystemBackupFlushers = [
  ["角色档案", flushCharacters],
  ["聊天记录", flushMessages],
  ["朋友圈", flushMoments],
  ["阅读设置", flushReadingStore],
  ["共读数据", flushCoReadingStore],
  ["共写数据", flushReadingCoStoryStore],
  ["角色手机", flushCharacterPhoneRepository],
  ["角色心声", flushInnerVoiceRepository],
];

const LIGHT_BACKUP_FLUSHER_NAMES = new Set(["角色档案", "聊天记录", "角色心声"]);

async function flushSystemBackupRepositories(flushers: SystemBackupFlushers = DEFAULT_SYSTEM_BACKUP_FLUSHERS, kind: SystemBackupKind = "full"): Promise<void> {
  if (kind === "light") flushers = flushers.filter(([name]) => LIGHT_BACKUP_FLUSHER_NAMES.has(name));
  const results = await Promise.all(flushers.map(async ([name, flush]) => ({ name, result: await flush() })));
  const failures = results.filter(({ result }) => !result.success)
    .map(({ name, result }) => `${name}（${result.error || "write"}）`);
  if (failures.length > 0) throw new Error(`系统备份已取消：以下数据尚未可靠写入，避免导出旧副本：${failures.join("、")}`);
}

async function loadSystemBackupIndexedDbValue(key: string): Promise<unknown | null> {
  if (key === CHARACTER_PHONE_INDEXED_DB_KEY) return characterPhoneDb.loadAll();
  if (key === INNER_VOICE_INDEXED_DB_KEY) {
    const loaded = await loadInnerVoiceRecordsAsync([]);
    return loaded.valid ? loaded.value : loadInnerVoiceRecords([]).value;
  }
  return readingAssetDb.loadMetadataValue<unknown>(key);
}

async function saveSystemBackupIndexedDbValue(key: string, value: unknown): Promise<void> {
  if (key === CHARACTER_PHONE_INDEXED_DB_KEY) {
    if (!Array.isArray(value)) throw new Error("备份中的角色手机数据格式无效");
    await characterPhoneDb.replaceAll(value as never[]);
    return;
  }
  if (key === INNER_VOICE_INDEXED_DB_KEY) {
    if (!Array.isArray(value)) throw new Error("备份中的角色心声数据格式无效");
    const saved = await saveInnerVoiceRecords(value as never[]);
    if (!saved.success) throw new Error(`恢复心声数据失败：${saved.error || "write"}`);
    return;
  }
  await readingAssetDb.saveMetadataValue(key, cloneJson(value));
}

async function deleteSystemBackupIndexedDbValue(key: string): Promise<void> {
  if (key === CHARACTER_PHONE_INDEXED_DB_KEY) {
    await characterPhoneDb.clearAll();
    return;
  }
  if (key === INNER_VOICE_INDEXED_DB_KEY) {
    const cleared = await saveInnerVoiceRecords([]);
    if (!cleared.success) throw new Error(`清理心声数据失败：${cleared.error || "write"}`);
    return;
  }
  await readingAssetDb.deleteMetadataValue(key);
}

/**
 * Reads all backup channels after pending repository writes have settled.
 * This is intentionally async: localStorage alone is no longer the source of
 * truth for character and Moments data.
 */
export async function buildSystemBackup(
  storage: Storage,
  localStorageKeys: readonly string[],
  flushers: SystemBackupFlushers = DEFAULT_SYSTEM_BACKUP_FLUSHERS,
  includeDynamicKeys = false,
  kind: SystemBackupKind = "full",
  onMediaProgress?: SystemBackupMediaProgress,
): Promise<SystemBackupEnvelope> {
  if (memoryContentStore.active && !(await memoryContentStore.flush()).success) throw new Error("记忆尚未保存，不能导出成功备份。请保留页面并检查存储诊断。");
  const memoryKeys = localStorageKeys.includes(storageKeys.characterKnowledgeClaims) || localStorageKeys.includes(storageKeys.memoryVaultItems) ? Object.keys(memoryBackupSnapshot()) : [];
  const backupLocalStorageKeys = includeDynamicLocalStorageKeys(storage, [...new Set([...localStorageKeys, ...memoryKeys])], includeDynamicKeys, kind);
  const localStorageBeforeFlush = readLocalStorage(storage, backupLocalStorageKeys);
  await flushSystemBackupRepositories(flushers, kind);
  const indexedDbKeys = kind === "light" ? SYSTEM_BACKUP_LIGHT_INDEXED_DB_KEYS : SYSTEM_BACKUP_INDEXED_DB_KEYS;
  const indexedDbEntries = await Promise.all(indexedDbKeys.map(async (key) => [
    key,
    await loadSystemBackupIndexedDbValue(key),
  ] as const));
  const contentEntries = await Promise.all([
    isMessageEntryStoreEnabled() ? messageEntryDb.loadAll().then((value) => [SYSTEM_BACKUP_CONTENT_ENTRY_KEYS[0], value] as const) : Promise.resolve([SYSTEM_BACKUP_CONTENT_ENTRY_KEYS[0], null] as const),
    isOfflineStoryEntryStoreEnabled() ? offlineStoryEntryDb.loadAll().then((value) => [SYSTEM_BACKUP_CONTENT_ENTRY_KEYS[1], value] as const) : Promise.resolve([SYSTEM_BACKUP_CONTENT_ENTRY_KEYS[1], null] as const),
  ]);

  const localStorageAfterFlush = readLocalStorage(storage, backupLocalStorageKeys);
  const localStorage = Object.fromEntries(backupLocalStorageKeys.map((key) => [
    key,
    isMemoryContentKey(key) && memoryContentStore.active ? localStorageAfterFlush[key] ?? null
      : localStorageAfterFlush[key] ?? localStorageBeforeFlush[key] ?? null,
  ])) as SystemBackupLocalStorage;
  if (Array.isArray(indexedDbEntries.find(([key]) => key === INNER_VOICE_INDEXED_DB_KEY)?.[1])) {
    localStorage.phone_inner_voice_records = null;
  }

  // Absent modules are exported as explicit null markers. Filtering them
  // out made restore keep whatever the target device already had, so data
  // deleted before export resurrected from the target's stale copy.
  const indexedDb = Object.fromEntries([
    ...indexedDbEntries,
    ...contentEntries,
  ].map(([key, value]) => [key, value === null || value === undefined ? null : cloneJson(value)]));
  mergeMomentBackupCopies(localStorage, indexedDb);

  // Full backups carry every binary asset store so assetId references
  // resolve after restore. A media read failure aborts the export rather
  // than silently producing a backup with dangling references.
  const media = kind === "full" ? await collectSystemBackupMedia(onMediaProgress) : undefined;

  const envelope = {
    format: SYSTEM_BACKUP_FORMAT,
    version: SYSTEM_BACKUP_VERSION,
    kind,
    exportedAt: Date.now(),
    localStorage,
    indexedDb,
    ...(media ? { media } : {}),
  };
  return { ...envelope, checksum: checksumPayload(envelope) };
}

/**
 * Captures every known IndexedDB module, including an explicit null marker for
 * an absent module. Import rollback uses this complete snapshot so a failure
 * after one module has been written can restore both existing and newly
 * created entry stores.
 */
export async function snapshotSystemBackupIndexedDb(): Promise<SystemBackupIndexedDb> {
  const metadataEntries = await Promise.all(SYSTEM_BACKUP_INDEXED_DB_KEYS.map(async (key) => [
    key,
    await loadSystemBackupIndexedDbValue(key),
  ] as const));
  const contentEntries = await Promise.all([
    isMessageEntryStoreEnabled() ? messageEntryDb.loadAll().then((value) => [SYSTEM_BACKUP_CONTENT_ENTRY_KEYS[0], value] as const) : Promise.resolve([SYSTEM_BACKUP_CONTENT_ENTRY_KEYS[0], null] as const),
    isOfflineStoryEntryStoreEnabled() ? offlineStoryEntryDb.loadAll().then((value) => [SYSTEM_BACKUP_CONTENT_ENTRY_KEYS[1], value] as const) : Promise.resolve([SYSTEM_BACKUP_CONTENT_ENTRY_KEYS[1], null] as const),
  ]);
  await flushInnerVoiceRepository();
  return Object.fromEntries([...metadataEntries, ...contentEntries].map(([key, value]) => [key, value == null ? null : cloneJson(value)]));
}

/**
 * Accepts the v2 envelope and the legacy flat object format. The caller still
 * validates localStorage keys because it owns the product-specific allowlist.
 */
export function parseSystemBackup(value: unknown): {
  localStorage: SystemBackupLocalStorage;
  indexedDb: SystemBackupIndexedDb;
  media?: SystemBackupMedia;
  legacy: boolean;
  kind?: SystemBackupKind;
  integrityWarning?: string;
} {
  if (!isRecord(value)) throw new Error("无效的备份文件格式！");

  if (value.format === SYSTEM_BACKUP_FORMAT) {
    if (typeof value.version !== "number" || !SYSTEM_BACKUP_SUPPORTED_VERSIONS.has(value.version) || !isRecord(value.localStorage) || !isRecord(value.indexedDb)) {
      throw new Error("不支持的系统备份版本或格式！");
    }
    if (value.kind !== undefined && value.kind !== "full" && value.kind !== "light") {
      throw new Error("不支持的系统备份版本或格式！");
    }
    const localStorage: SystemBackupLocalStorage = Object.fromEntries(Object.entries(value.localStorage).map(([key, entry]) => {
      if (entry !== null && typeof entry !== "string") throw new Error("系统备份中的本地数据格式无效！");
      return [key, entry];
    })) as SystemBackupLocalStorage;
    const media = value.media === undefined ? undefined : parseSystemBackupMedia(value.media);
    let integrityWarning: string | undefined;
    if (value.checksum !== undefined) {
      if (typeof value.checksum !== "string" || value.checksum !== checksumPayload({
        format: SYSTEM_BACKUP_FORMAT,
        version: value.version as typeof SYSTEM_BACKUP_VERSION,
        kind: value.kind as SystemBackupKind | undefined,
        exportedAt: value.exportedAt as number,
        localStorage,
        indexedDb: value.indexedDb,
        media,
      })) {
        // Older v3 exports signed the payload before the final sanitization and
        // offline-story merge. Keep the data recoverable, but make the caller
        // obtain an explicit confirmation before restoring an unverified file.
        integrityWarning = "备份校验值不一致，文件可能来自旧版导出或曾被修改。";
      }
    }
    const indexedDb = normalizeSystemBackupIndexedDb(value.indexedDb);
    mergeMomentBackupCopies(localStorage, indexedDb);
    if (!Array.isArray(indexedDb["inner-voice-v1"])) {
      const legacyVoice = localStorage.phone_inner_voice_records;
      if (typeof legacyVoice === "string") {
        try {
          const parsed = JSON.parse(legacyVoice);
          if (Array.isArray(parsed)) indexedDb["inner-voice-v1"] = parsed;
        } catch {
          // Leave malformed legacy data available through its original key.
        }
      }
    }
    return {
      localStorage,
      indexedDb,
      ...(media ? { media } : {}),
      legacy: false,
      kind: value.kind as SystemBackupKind | undefined,
      integrityWarning,
    };
  }

  if (Object.keys(value).some((key) => key.startsWith("indexedDb") || key === "format" || key === "version")) {
    throw new Error("不支持的系统备份版本或格式！");
  }
  const localStorage: SystemBackupLocalStorage = Object.fromEntries(Object.entries(value).map(([key, entry]) => {
    if (entry !== null && typeof entry !== "string") throw new Error("备份中的本地数据格式无效！");
    return [key, entry];
  })) as SystemBackupLocalStorage;
  const indexedDb: SystemBackupIndexedDb = {};
  const legacyMappings: Array<[string, string, string]> = [
    ["phone_characters_v3", "phone_characters", "character-archive-v4"],
    ["phone_moments_v3", "phone_moments_v3", "moments-v4"],
    ["phone_messages_v3", "phone_messages", "message-entry-v1"],
    ["phone_inner_voice_records", "phone_inner_voice_records", "inner-voice-v1"],
  ];
  for (const [preferredKey, fallbackKey, metadataKey] of legacyMappings) {
    const raw = localStorage[preferredKey] ?? localStorage[fallbackKey];
    if (typeof raw !== "string") continue;
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) indexedDb[metadataKey] = parsed;
    } catch {
      // Keep the legacy payload available for the normal localStorage path.
    }
  }
  return { localStorage, indexedDb, legacy: true };
}

/**
 * Read-only recovery inspection. It deliberately never writes to localStorage
 * or IndexedDB and returns only shape/count metadata, so an invalid backup can
 * be reviewed before the destructive part of restore is even considered.
 */
export function inspectSystemBackup(value: unknown): SystemBackupInspectionReport {
  try {
    const parsed = parseSystemBackup(value);
    const modules = Object.entries(parsed.indexedDb).map(([key, entry]) => ({
      key,
      kind: Array.isArray(entry) ? "array" as const : entry === null ? "null" as const : isRecord(entry) ? "object" as const : "invalid" as const,
      ...(Array.isArray(entry) ? { recordCount: entry.length } : {}),
    }));
    const mediaCounts = countSystemBackupMedia(parsed.media);
    return {
      valid: modules.every((module) => module.kind !== "invalid"),
      legacy: parsed.legacy,
      kind: parsed.kind,
      version: isRecord(value) && typeof value.version === "number" ? value.version : undefined,
      localStorageKeyCount: Object.keys(parsed.localStorage).length,
      mediaEntryCount: mediaCounts.entries,
      mediaBytes: mediaCounts.bytes,
      modules,
    };
  } catch (error) {
    return {
      valid: false,
      legacy: false,
      localStorageKeyCount: 0,
      mediaEntryCount: 0,
      mediaBytes: 0,
      modules: [],
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

const CREDENTIAL_FIELD_PATTERN = /api[-_]?key$/i;
const CREDENTIAL_HEADER_PATTERN = /^(authorization|proxy-authorization|x-api-key|api-key|apikey|x-auth-token|auth-token|access-token)$/i;
/** Local keys whose payloads can carry API credentials. */
const CREDENTIAL_LOCAL_STORAGE_KEYS = new Set([
  "phone_settings",
  "phone_presets",
  "phone_characters",
  "phone_characters_v3",
  "phone_mcp_servers_v1",
]);
const CREDENTIAL_INDEXED_DB_KEYS = new Set(["character-archive-v4"]);

function stripCredentialFields(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripCredentialFields);
  if (!isRecord(value)) return value;
  return Object.fromEntries(Object.entries(value).map(([key, entry]) => {
    if (CREDENTIAL_FIELD_PATTERN.test(key) && typeof entry === "string") return [key, ""];
    if (key === "customHeaders" && isRecord(entry)) {
      return [key, Object.fromEntries(Object.entries(entry).map(([header, headerValue]) => [
        header,
        CREDENTIAL_HEADER_PATTERN.test(header) ? "" : headerValue,
      ]))];
    }
    return [key, stripCredentialFields(entry)];
  }));
}

/**
 * Returns a copy of the backup with API keys blanked out: settings and
 * preset keys, TTS/image/memory-embedding keys nested in settings,
 * per-character API configs, and credential headers in MCP server configs.
 * Field shape is preserved (empty string) so restore stays valid and the
 * user only has to refill the keys. Export uses this by default; including
 * plaintext credentials is an explicit opt-in.
 */
export function stripSystemBackupApiKeys(backup: SystemBackupEnvelope): SystemBackupEnvelope {
  const localStorage = Object.fromEntries(Object.entries(backup.localStorage).map(([key, value]) => {
    if (value === null || !CREDENTIAL_LOCAL_STORAGE_KEYS.has(key)) return [key, value];
    try {
      return [key, JSON.stringify(stripCredentialFields(JSON.parse(value)))];
    } catch {
      return [key, value];
    }
  })) as SystemBackupLocalStorage;
  const indexedDb = Object.fromEntries(Object.entries(backup.indexedDb).map(([key, value]) => [
    key,
    CREDENTIAL_INDEXED_DB_KEYS.has(key) ? stripCredentialFields(cloneJson(value)) : value,
  ])) as SystemBackupIndexedDb;
  const stripped = { ...backup, localStorage, indexedDb };
  return { ...stripped, checksum: checksumPayload(stripped) };
}

export async function restoreSystemBackupIndexedDb(indexedDb: SystemBackupIndexedDb): Promise<IndexedDbRestoreReport> {
  const normalizedIndexedDb = normalizeSystemBackupIndexedDb(indexedDb);
  const previousValues = new Map<string, unknown | null>();
  const keysToRestore = SYSTEM_BACKUP_INDEXED_DB_KEYS.filter((key) => Object.hasOwn(normalizedIndexedDb, key));
  const contentKeysToRestore = SYSTEM_BACKUP_CONTENT_ENTRY_KEYS.filter((key) => Object.hasOwn(normalizedIndexedDb, key));
  const knownKeys = new Set<string>([...SYSTEM_BACKUP_INDEXED_DB_KEYS, ...SYSTEM_BACKUP_CONTENT_ENTRY_KEYS]);
  const skippedKeys = Object.keys(normalizedIndexedDb).filter((key) => !knownKeys.has(key));
  let legacyMessageEntryRestored = false;
  for (const key of keysToRestore) {
    previousValues.set(key, await loadSystemBackupIndexedDbValue(key));
  }

  try {
    for (const key of keysToRestore) {
      const value = normalizedIndexedDb[key];
      if (value === null || value === undefined) {
        await deleteSystemBackupIndexedDbValue(key);
      } else {
        await saveSystemBackupIndexedDbValue(key, value);
      }
    }
    // A pre-entry-store backup may contain the retained messages-v4 snapshot
    // but no entry-store payload. If the current device already uses the new
    // path, import that legacy snapshot into it so importing an old backup
    // cannot silently leave the current chat data in place.
    if (!contentKeysToRestore.includes("message-entry-v1")
      && Array.isArray(normalizedIndexedDb["messages-v4"])
      && isMessageEntryStoreEnabled()) {
      previousValues.set("message-entry-v1", await messageEntryDb.loadAll());
      await messageEntryDb.replaceAll(normalizedIndexedDb["messages-v4"] as never[]);
      legacyMessageEntryRestored = true;
    }
    for (const key of contentKeysToRestore) {
      const value = normalizedIndexedDb[key];
      if (value !== null && !Array.isArray(value)) throw new Error(`备份中的 ${key} 数据格式无效`);
      if (key === "message-entry-v1") {
        previousValues.set(key, isMessageEntryStoreEnabled() ? await messageEntryDb.loadAll() : null);
        if (value === null) {
          await messageEntryDb.clearAll();
          disableMessageEntryStore();
        } else {
          await messageEntryDb.replaceAll(value as never[]);
          const enabled = enableMessageEntryStore();
          if (!enabled.success) throw new Error(`无法启用聊天条目库：${enabled.error || "write"}`);
        }
      } else if (key === "offline-story-entry-v1") {
        previousValues.set(key, isOfflineStoryEntryStoreEnabled() ? await offlineStoryEntryDb.loadAll() : null);
        if (value === null) {
          await offlineStoryEntryDb.clearAll();
          disableOfflineStoryEntryStore();
        } else {
          await offlineStoryEntryDb.replaceAll(value as never[]);
          const enabled = enableOfflineStoryEntryStore();
          if (!enabled.success) throw new Error(`无法启用线下条目库：${enabled.error || "write"}`);
        }
      }
    }
    return { restoredKeys: [...keysToRestore, ...contentKeysToRestore, ...(legacyMessageEntryRestored ? ["message-entry-v1"] : [])], skippedKeys };
  } catch (error) {
    const rollbackErrors: string[] = [];
    // Restore the exact pre-import values. This is a compensating transaction:
    // it never deletes a key unless that key was absent before the import.
    for (const [key, previousValue] of previousValues) {
      try {
        if (previousValue === null || previousValue === undefined) {
          await deleteSystemBackupIndexedDbValue(key);
        } else {
          await saveSystemBackupIndexedDbValue(key, previousValue);
        }
      } catch (rollbackError) {
        console.error("IndexedDB backup restore rollback failed:", rollbackError);
        rollbackErrors.push(`IndexedDB 元数据 ${key}: ${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}`);
      }
    }
    for (const key of contentKeysToRestore) {
      try {
        const previousValue = previousValues.get(key);
        if (key === "message-entry-v1") {
          if (Array.isArray(previousValue)) {
            await messageEntryDb.replaceAll(previousValue as never[]);
            enableMessageEntryStore();
          } else {
            await messageEntryDb.clearAll();
            disableMessageEntryStore();
          }
        } else if (key === "offline-story-entry-v1") {
          if (Array.isArray(previousValue)) {
            await offlineStoryEntryDb.replaceAll(previousValue as never[]);
            enableOfflineStoryEntryStore();
          } else {
            await offlineStoryEntryDb.clearAll();
            disableOfflineStoryEntryStore();
          }
        }
      } catch (rollbackError) {
        console.error("Content entry backup restore rollback failed:", rollbackError);
        rollbackErrors.push(`${key}: ${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}`);
      }
    }
    if (legacyMessageEntryRestored) {
      try {
        const previousValue = previousValues.get("message-entry-v1");
        if (Array.isArray(previousValue)) {
          await messageEntryDb.replaceAll(previousValue as never[]);
          enableMessageEntryStore();
        } else {
          await messageEntryDb.clearAll();
          disableMessageEntryStore();
        }
      } catch (rollbackError) {
        console.error("Legacy message entry backup rollback failed:", rollbackError);
        rollbackErrors.push(`message-entry-v1 legacy: ${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}`);
      }
    }
    const message = error instanceof Error ? error.message : String(error);
    throw new SystemBackupRestoreError(
      rollbackErrors.length > 0
        ? `${message}；回滚仍有 ${rollbackErrors.length} 项失败，请立即导出诊断报告并保留原始备份。`
        : message,
      rollbackErrors,
    );
  }
}
