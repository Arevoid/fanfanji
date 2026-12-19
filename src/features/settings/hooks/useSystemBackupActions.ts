import type { ChangeEvent } from "react";
import type { OfflineStory } from "../../../types";
import { notifyForumStateChanged } from "../../../core/storage/repositories/forumRepository";
import { notifyAppearanceSettingsChanged } from "../../../core/storage/repositories/appearanceRepository";
import { offlineStoryDb } from "../../../core/storage/offlineStoryDb";
import { mergeOfflineStoryCollections } from "../../../core/storage/repositories/offlineRepository";
import { buildSystemBackup, checksumPayload, collectSystemBackupMedia, countSystemBackupMedia, filterSystemBackupLocalStorageForRestore, inspectSystemBackup, parseSystemBackup, restoreSystemBackupIndexedDb, restoreSystemBackupMedia, snapshotSystemBackupIndexedDb, iterateSystemBackupJson, memoryBackupSnapshot, isMemoryContentKey, restoreMemoryBackupEntries, applyLegacyMemoryJournal, prepareMemoryBackupEntries, isSystemBackupDynamicKey, stripSystemBackupApiKeys, SYSTEM_BACKUP_INDEXED_DB_KEYS, SYSTEM_BACKUP_CONTENT_ENTRY_KEYS, type SystemBackupKind } from "../systemBackup";
import { getLocalStorage, listLocalStorageKeys, readString, remove as removeStoredValue, writeString } from "../../../core/storage/storageAdapter";
import { storageKeys } from "../../../core/storage/storageKeys";
import { missingMemoryBackupKeys } from "../../../core/storage/memoryBackupKeys";

interface UseSystemBackupActionsOptions {
  backupKeys: ReadonlySet<string>;
  fullBackupKeys: readonly string[];
  lightBackupKeys: readonly string[];
  sanitizeValue: (key: string, value: string | null, source?: Record<string, unknown>) => string | null;
  onBackupCompleted?: (timestamp: number) => void;
  onBackupProgress?: (progress: SystemBackupProgress | null) => void;
}

function snapshotLocalStorage(): Map<string, string> {
  const snapshot = new Map<string, string>(Object.entries(memoryBackupSnapshot()));
  for (const key of listLocalStorageKeys()) {
    const value = readString(key).value;
    if (value !== null) snapshot.set(key, value);
  }
  return snapshot;
}

function downloadOriginalBackupFile(file: File): void {
  const url = URL.createObjectURL(file);
  const link = document.createElement("a");
  const safeName = (file.name || "backup.json").replace(/[^a-zA-Z0-9._-]/g, "_");
  link.href = url;
  link.download = `fanfanji_original_${safeName}`;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}

async function assertBackupStorageCapacity(entries: readonly [string, string | null][]): Promise<void> {
  if (typeof navigator === "undefined" || !navigator.storage?.estimate) return;
  const estimate = await navigator.storage.estimate();
  if (!estimate.quota || estimate.usage === undefined) return;
  const additionalBytes = entries
    .filter(([, value]) => typeof value === "string")
    .reduce((total, [key, value]) => total + Math.max(0, (value?.length || 0) - (readString(key).value?.length || 0)) * 2, 0);
  if (estimate.usage + additionalBytes > estimate.quota * 0.95) {
    throw new Error("浏览器本地存储空间不足，请先清理存储数据后再导入。线下故事会单独保存，不占用本地配置空间。");
  }
}

export interface SystemBackupProgress {
  phase: "export" | "import";
  done: number;
  total: number;
  label: string;
}

export function useSystemBackupActions({ backupKeys, fullBackupKeys, lightBackupKeys, sanitizeValue, onBackupCompleted, onBackupProgress }: UseSystemBackupActionsOptions) {
  // Progress lives in the caller so this hook stays callable outside a
  // component render in tests; the panel receives it as a prop.
  const setBackupProgress = (progress: SystemBackupProgress | null) => onBackupProgress?.(progress);
  const downloadBackup = async (keys: readonly string[], includeDynamicKeys = false, kind: SystemBackupKind = "full", includeApiKeys = false): Promise<void> => {
    setBackupProgress({ phase: "export", done: 0, total: 0, label: "准备" });
    try {
    const backup = await buildSystemBackup(getLocalStorage()!, keys, undefined, includeDynamicKeys, kind, (done, total, label) => {
      setBackupProgress({ phase: "export", done, total, label });
    });
    const backupData = {
      ...backup,
      localStorage: Object.fromEntries(Object.entries(backup.localStorage).map(([key, value]) => [
        key,
        sanitizeValue(key, value),
      ])),
    };
    if (keys.includes("phone_offline_stories")) {
      try {
        const localStories = JSON.parse(backupData.localStorage.phone_offline_stories || "[]") as OfflineStory[];
        const durableStories = await offlineStoryDb.loadAll();
        backupData.localStorage.phone_offline_stories = JSON.stringify(mergeOfflineStoryCollections(
          Array.isArray(localStories) ? localStories : [],
          durableStories,
        ));
      } catch (error) {
        console.warn("Unable to include the durable offline-story copy in this backup.", error);
      }
    }
    // Sanitization can change the exported localStorage payload. Re-sign the
    // final bytes so an exported backup can pass checksum verification when it
    // is imported again.
    const signedBackupData = { ...backupData, checksum: checksumPayload(backupData) };
    // Credentials are stripped by default; plaintext API keys only leave
    // the device when the user explicitly opts in at export time.
    const exportData = includeApiKeys ? signedBackupData : stripSystemBackupApiKeys(signedBackupData);
    const blob = new Blob([...iterateSystemBackupJson(exportData)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    const dateStr = new Date().toISOString().slice(0, 10).replace(/-/g, "");
    link.href = url;
    link.download = `xiaoshouji_backup_${dateStr}.json`;
    document.body.appendChild(link);
    link.click();
    const timestamp = Date.now();
    writeString(storageKeys.lastBackupAt, String(timestamp));
    onBackupCompleted?.(timestamp);
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
    } finally {
      setBackupProgress(null);
    }
  };

  const handleExportFull = (includeApiKeys = false) => downloadBackup(fullBackupKeys, true, "full", includeApiKeys);
  const handleExportLight = (includeApiKeys = false) => downloadBackup(lightBackupKeys, false, "light", includeApiKeys);

  const handleSystemBackupImport = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = async () => {
      try {
        const parsedBackup = parseSystemBackup(JSON.parse(reader.result as string));
        const entries = Object.entries(parsedBackup.localStorage);
        const isAllowedLocalStorageKey = (key: string) => backupKeys.has(key)
          || isSystemBackupDynamicKey(key)
          || isMemoryContentKey(key);
        if (entries.length === 0 || entries.some(([key, value]) => !isAllowedLocalStorageKey(key) || (value !== null && typeof value !== "string"))) {
          throw new Error("非有效的小手机备份文件！");
        }
        const mediaCounts = countSystemBackupMedia(parsedBackup.media);
        const scopeText = parsedBackup.kind === "light"
          ? "这是轻量备份，只会覆盖聊天、档案馆、世界书、记忆书、日记和线上线下数据，其他应用、设置和媒体文件不会被改动"
          : parsedBackup.media
            ? `这将会覆盖当前所有对话、人设、设置、世界书数据，以及全部媒体文件（表情包、图片、音频、字体、影视与阅读文件，共 ${mediaCounts.entries} 项）`
            : "这将会覆盖当前所有对话、人设、设置和世界书数据；这份备份不含媒体文件，当前设备上的表情包、图片等媒体不会被改动";
        const confirmationMessage = parsedBackup.integrityWarning
          ? `${parsedBackup.integrityWarning}\n\n文件结构仍然完整，但无法证明内容未被修改。确定仍要尝试恢复吗？${scopeText}，且不可撤销！`
          : `确定要导入此备份吗？${scopeText}且不可撤销！`;
        if (!confirm(confirmationMessage)) return;
        const entriesToWrite = filterSystemBackupLocalStorageForRestore(entries, parsedBackup.indexedDb);
        await assertBackupStorageCapacity(entriesToWrite);
        const snapshot = snapshotLocalStorage();
        const indexedDbSnapshot = await snapshotSystemBackupIndexedDb();
        // Snapshot current media only when the backup carries a media
        // section; old/light backups must not touch target media at all.
        const mediaSnapshot = parsedBackup.media ? await collectSystemBackupMedia() : undefined;
        const writtenKeys: string[] = [];
        const memoryEntries = prepareMemoryBackupEntries(parsedBackup.localStorage);
        const previousOfflineStories = await offlineStoryDb.loadAll();
        let indexedDbRestoreReport = { restoredKeys: [] as string[], skippedKeys: [] as string[] };
        const hasOfflineEntryBackup = Array.isArray(parsedBackup.indexedDb["offline-story-entry-v1"]);
        const restoredOfflineStories = hasOfflineEntryBackup ? undefined : entries.find(([key]) => key === "phone_offline_stories")?.[1];
        // A full backup replaces the whole module set: modules absent from
        // the file were absent at export time and must not survive from the
        // target device. Light/legacy backups only touch what they carry.
        const indexedDbToRestore = parsedBackup.kind === "full"
          ? Object.fromEntries([...SYSTEM_BACKUP_INDEXED_DB_KEYS, ...SYSTEM_BACKUP_CONTENT_ENTRY_KEYS].map((key) => [key, parsedBackup.indexedDb[key] ?? null]))
          : parsedBackup.indexedDb;
        try {
          for (const key of missingMemoryBackupKeys(parsedBackup.localStorage)) {
            writtenKeys.push(key);
            if (isMemoryContentKey(key)) { memoryEntries[key] = null; continue; }
            const removed = removeStoredValue(key);
            if (!removed.success) throw new Error(`清理旧记忆进度失败：${key}`);
          }
          for (const [key, value] of entriesToWrite) {
            if (key === "phone_memory_restore_transaction_v1") continue;
            if (isMemoryContentKey(key) && value === null) { memoryEntries[key] = null; continue; }
            if (value === null) {
              // Explicit null marker = deleted/absent at export time.
              // Skipping it would resurrect the target device's stale copy.
              writtenKeys.push(key);
              const removed = removeStoredValue(key);
              if (!removed.success) throw new Error(`清理旧数据失败：${key}`);
              continue;
            }
            if (typeof value !== "string") continue;
            writtenKeys.push(key);
            const restoredValue = sanitizeValue(key, value, parsedBackup.localStorage) || value;
            if (isMemoryContentKey(key)) { JSON.parse(restoredValue); memoryEntries[key] = restoredValue; continue; }
            const writeResult = writeString(key, restoredValue);
            if (!writeResult.success) throw new Error(`恢复 ${key} 失败：${writeResult.error || "write"}`);
          }
          const consistentMemory = new Map(Object.entries(memoryEntries).filter((entry): entry is [string, string] => entry[1] !== null));
          applyLegacyMemoryJournal(consistentMemory, parsedBackup.localStorage.phone_memory_restore_transaction_v1 ?? null);
          for (const key of Object.keys(memoryEntries)) memoryEntries[key] = consistentMemory.get(key) ?? null;
          for (const [key, raw] of consistentMemory) memoryEntries[key] = raw;
          indexedDbRestoreReport = await restoreSystemBackupIndexedDb(indexedDbToRestore);
          if (typeof restoredOfflineStories === "string") {
            const parsedStories = JSON.parse(restoredOfflineStories) as unknown;
            if (!Array.isArray(parsedStories)) throw new Error("线下故事备份格式无效");
            await offlineStoryDb.replaceAll(parsedStories as OfflineStory[]);
          } else if (restoredOfflineStories === null) {
            // Explicit null marker: offline stories were deleted/absent at
            // export time and must not resurrect from the target device.
            await offlineStoryDb.replaceAll([]);
          }
          if (parsedBackup.kind === "full") {
            // Dynamic per-instance keys present here but absent from a full
            // backup were deleted before export; remove them instead of
            // stitching old and new state together.
            const backupKeySet = new Set(entries.map(([key]) => key));
            for (const key of listLocalStorageKeys()) {
              if (!isSystemBackupDynamicKey(key) || backupKeySet.has(key)) continue;
              writtenKeys.push(key);
              const removed = removeStoredValue(key);
              if (!removed.success) throw new Error(`清理旧数据失败：${key}`);
            }
          }
          if (parsedBackup.media) {
            setBackupProgress({ phase: "import", done: 0, total: mediaCounts.entries, label: "媒体" });
            await restoreSystemBackupMedia(parsedBackup.media, (done, total, label) => {
              setBackupProgress({ phase: "import", done, total, label });
            });
          }
          const memoryWrite = await restoreMemoryBackupEntries(memoryEntries);
          if (!memoryWrite.success) throw new Error(`记忆数据库恢复失败：${memoryWrite.error}`);
        } catch (writeError) {
          const restoreMemory: Record<string, string | null> = {};
          for (const key of writtenKeys) {
            const previousValue = snapshot.get(key);
            if (isMemoryContentKey(key)) { restoreMemory[key] = previousValue ?? null; continue; }
            try {
              if (previousValue === undefined) removeStoredValue(key);
              else writeString(key, previousValue);
            } catch (rollbackError) {
              console.error("Backup restore rollback failed:", rollbackError);
            }
          }
          await restoreMemoryBackupEntries(restoreMemory);
          try {
            await offlineStoryDb.replaceAll(previousOfflineStories);
          } catch (offlineRollbackError) {
            console.error("Backup restore offline-story rollback failed:", offlineRollbackError);
          }
          try {
            await restoreSystemBackupIndexedDb(indexedDbSnapshot);
          } catch (indexedDbRollbackError) {
            console.error("Backup restore IndexedDB rollback failed:", indexedDbRollbackError);
          }
          if (mediaSnapshot) {
            try {
              await restoreSystemBackupMedia(mediaSnapshot);
            } catch (mediaRollbackError) {
              console.error("Backup restore media rollback failed:", mediaRollbackError);
            }
          }
          throw writeError;
        }
        if (entries.some(([key]) => key.startsWith("phone_forum_"))) notifyForumStateChanged();
        if (entries.some(([key]) => key === "phone_appearance_settings")) notifyAppearanceSettingsChanged();
        if (entries.length === 1 && entries[0][0] === "phone_appearance_settings") {
          alert("外观设置已恢复并立即应用。");
          return;
        }
        const restoredModuleCount = indexedDbRestoreReport.restoredKeys.length + (typeof restoredOfflineStories === "string" ? 1 : 0);
        const skippedModuleText = indexedDbRestoreReport.skippedKeys.length > 0 ? `，跳过 ${indexedDbRestoreReport.skippedKeys.length} 个未知 IndexedDB 模块` : "";
        alert(`导入成功！已恢复 ${writtenKeys.length + restoredModuleCount} 个模块${skippedModuleText}。应用即将刷新加载新数据。`);
        window.location.reload();
      } catch (error: any) {
        alert("导入备份失败: " + error.message);
      } finally {
        setBackupProgress(null);
        event.target.value = "";
      }
    };
    reader.readAsText(file);
  };

  const handleSystemBackupInspect = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const report = inspectSystemBackup(JSON.parse(reader.result as string));
        const modules = report.modules.map((module) => `${module.key}: ${module.kind}${module.recordCount === undefined ? "" : ` (${module.recordCount} 条)`}`).join("；") || "无 IndexedDB 模块";
        const message = report.valid
          ? `只读检查通过：${report.legacy ? "旧版" : `v${report.version ?? "?"}`} 备份，${report.localStorageKeyCount} 个本地数据项，媒体 ${report.mediaEntryCount} 项（约 ${(report.mediaBytes / 1024 / 1024).toFixed(1)} MB）。${modules}`
          : `只读检查未通过：${report.error || "备份包含无法识别的数据模块"}`;
        alert(message);
        if (confirm("只读恢复模式不会修改当前数据。是否另存这份原始备份，以便后续恢复或交给维护者分析？")) {
          downloadOriginalBackupFile(file);
        }
      } catch (error) {
        alert(`只读检查失败：${error instanceof Error ? error.message : String(error)}`);
      } finally {
        event.target.value = "";
      }
    };
    reader.readAsText(file);
  };

  return { handleExportFull, handleExportLight, downloadBackup, handleSystemBackupImport, handleSystemBackupInspect };
}
