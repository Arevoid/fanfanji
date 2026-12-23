import { getLocalStorage, listLocalStorageKeys, remove } from "../../core/storage/storageAdapter";
import { storageKeys } from "../../core/storage/storageKeys";
import { messageEntryDb } from "../../core/storage/messageEntryDb";
import { offlineStoryDb } from "../../core/storage/offlineStoryDb";
import { offlineStoryEntryDb } from "../../core/storage/offlineStoryEntryDb";
import { saveInnerVoiceRecords } from "../../core/storage/repositories/innerVoiceRepository";
import { readingAssetDb } from "../../core/storage/readingAssetDb";
import { cinemaAssetDb } from "../../core/storage/cinemaAssetDb";
import { characterPhoneDb } from "../../core/storage/characterPhoneDb";
import { audioDb } from "../../core/storage/audioDb";
import { cleanupOrphanedStorageResources } from "../../core/storage/storageDiagnostics";
import { CANONICAL_MEMORY_STORAGE_KEYS, SEMANTIC_MEMORY_INDEX_METADATA_PREFIX } from "../../core/storage/memoryContentKeys";
import { clearTruthVectorIndexRecords } from "../../core/storage/truthVectorIndexDb";
import { memoryProjectionJobRepository } from "../../core/storage/repositories/memoryProjectionJobRepository";
import { invalidateMemoryCaches } from "../../core/storage/memoryCacheInvalidation";

/**
 * Formal app data is intentionally separate from rebuildable caches.  Every
 * app owns an explicit whitelist here; deleting one app never falls back to
 * localStorage.clear(), so settings and unselected apps remain untouched.
 */
export type UserDataAppId =
  | "chat"
  | "characters"
  | "worldbook"
  | "moments"
  | "diary"
  | "notes"
  | "schedule"
  | "music"
  | "reading"
  | "cinema"
  | "offline"
  | "forum"
  | "memory"
  | "relationshipNetwork"
  | "characterPhone"
  | "sms"
  | "now"
  | "gallery"
  | "mcp";

interface UserDataAppOption {
  id: UserDataAppId;
  label: string;
  description: string;
}

export const USER_DATA_APP_OPTIONS: readonly UserDataAppOption[] = [
  { id: "now", label: "Now", description: "Character life observation records" },
  { id: "chat", label: "聊天", description: "聊天记录、会话状态和聊天生成数据" },
  { id: "characters", label: "档案馆", description: "角色、人设和角色关系资料" },
  { id: "worldbook", label: "世界书", description: "世界书词条和绑定信息" },
  { id: "moments", label: "朋友圈", description: "朋友圈动态、互动和生成记录" },
  { id: "diary", label: "日记", description: "日记正文、分享和草稿" },
  { id: "notes", label: "备忘录", description: "备忘录、待办和聊天引用记录" },
  { id: "schedule", label: "日程", description: "日程和提醒安排" },
  { id: "music", label: "音乐", description: "曲目、播放记录和音乐小组件状态" },
  { id: "reading", label: "阅读", description: "书籍、共读、分析和阅读资源" },
  { id: "cinema", label: "影视", description: "影视条目和本地视频资源" },
  { id: "offline", label: "线下", description: "线下剧本、设置和本地故事" },
  { id: "forum", label: "论坛", description: "帖子、回复、社区和论坛故事" },
  { id: "memory", label: "记忆书", description: "记忆库内容和记忆设置" },
  { id: "relationshipNetwork", label: "关系网", description: "关系图谱、NPC 和互动记录" },
  { id: "characterPhone", label: "角色手机", description: "所有角色手机及其独立数据" },
  { id: "sms", label: "短信", description: "短信手机号、时间线、短信专属记忆和记录" },
  { id: "gallery", label: "图片资源", description: "仅清理没有被任何应用引用的图片资源" },
  { id: "mcp", label: "MCP 工具", description: "外部 MCP 服务配置（不会清除聊天记录）" },
];

type DataManifest = {
  keys?: readonly string[];
  prefixes?: readonly string[];
  /**
   * readKey reads the pre-deletion snapshot of a localStorage key, so a
   * clearer can still find the binary ids recorded by the app being deleted
   * after its keys have been removed.
   */
  clearBinary?: (readKey: (key: string) => string | null) => Promise<void>;
};

/** Deletes exactly one module's record from the shared metadata store. */
const clearMetadataKey = (key: string) => readingAssetDb.deleteMetadataValue(key);

const clearOrphanedSharedAssets = async (): Promise<void> => {
  // Image/sticker binaries are shared by several apps.  Only remove records
  // proven to have no remaining reference, so deleting one app cannot break a
  // photo or sticker still used by an unselected app.
  await cleanupOrphanedStorageResources();
};

/**
 * Derived memory indexes hold plaintext copies (semantic index metadata and
 * truth vectors). They are rebuildable, so app deletion clears them whole
 * rather than trying to filter scopes that no longer exist.
 */
const clearCanonicalMemoryIndexes = async (): Promise<void> => {
  await readingAssetDb.deleteMetadataMatching((key) => key.startsWith(SEMANTIC_MEMORY_INDEX_METADATA_PREFIX));
  try { await clearTruthVectorIndexRecords(); } catch { /* no IndexedDB: no vectors can exist */ }
  try { await memoryProjectionJobRepository.clearAll(); } catch { /* same */ }
  invalidateMemoryCaches();
};

const USER_DATA_MANIFEST: Record<UserDataAppId, DataManifest> = {
  chat: {
    keys: [
      storageKeys.messages,
      storageKeys.legacyMessages,
      storageKeys.innerVoiceRecords,
      storageKeys.imageGenerationRecords,
      storageKeys.conversationSummaries,
      "phone_initiated_chat_ids",
      "phone_last_read_timestamps",
      "phone_friend_ids",
      "phone_immediate_summary_task",
      storageKeys.redPacketStatuses,
      storageKeys.proactiveActions,
      storageKeys.relationshipBlockedDeliveries,
      storageKeys.relationshipFriendRequests,
      ...CANONICAL_MEMORY_STORAGE_KEYS,
    ],
    prefixes: ["phone_memory_", "phone_character_memory_"],
    clearBinary: async () => {
      await clearCanonicalMemoryIndexes();
      await messageEntryDb.clearAll();
      await clearMetadataKey("messages-v4");
      const clearedVoices = await saveInnerVoiceRecords([]);
      if (!clearedVoices.success) throw new Error(`清理心声数据失败：${clearedVoices.error || "write"}`);
      await clearOrphanedSharedAssets();
    },
  },
  characters: {
    keys: [
      storageKeys.characters,
      storageKeys.legacyCharacters,
      storageKeys.characterRelationships,
      storageKeys.characterEvents,
      storageKeys.continuityRuntime,
      storageKeys.characterLifeRuntime,
      storageKeys.characterSchedule,
      ...CANONICAL_MEMORY_STORAGE_KEYS,
    ],
    prefixes: ["phone_memory_", "phone_character_memory_"],
    clearBinary: async () => {
      await clearCanonicalMemoryIndexes();
      await clearMetadataKey("character-archive-v4");
    },
  },
  worldbook: {
    keys: [storageKeys.worldBookEntries],
  },
  moments: {
    keys: [
      storageKeys.moments,
      storageKeys.momentGenerationTasks,
      storageKeys.momentTopicHistory,
      storageKeys.proactiveTopicHistory,
      "phone_last_viewed_moments_time",
      "phone_moment_comment_translations",
      "phone_moment_favorites",
      "phone_moment_translations",
    ],
    clearBinary: async () => {
      await clearMetadataKey("moments-v4");
      await clearOrphanedSharedAssets();
    },
  },
  diary: {
    keys: [
      storageKeys.diaryEntries,
      storageKeys.diaryShares,
      storageKeys.diaryGenerationTasks,
      storageKeys.diaryTranslations,
      storageKeys.diaryDrafts,
    ],
  },
  notes: {
    keys: ["phone_memo_notes", "phone_memo_todos", "phone_memo_chat_mention_ledger_v1", "phone_notes"],
  },
  schedule: {
    keys: [storageKeys.scheduleStore, storageKeys.characterSchedule, storageKeys.userSchedule, storageKeys.periodRecords],
  },
  music: {
    keys: [
      "phone_music_tracks",
      "phone_music_playlists",
      "phone_music_playback_history_v1",
      "phone_music_remote_library_v1",
      "phone_dual_music_widget_configs",
      "phone_identity_music_states",
      "phone_relationship_music_states",
    ],
    clearBinary: async (readKey) => {
      // The track-file store is shared with chat voice/TTS cache entries.
      // Delete only the files the music library records (id/audioAssetId);
      // audioDb additionally sweeps orphaned local-track- uploads and the
      // music-only cover store.
      const trackFileIds: string[] = [];
      try {
        const tracks: unknown = JSON.parse(readKey("phone_music_tracks") || "[]");
        if (Array.isArray(tracks)) {
          for (const track of tracks) {
            if (!track || typeof track !== "object") continue;
            const record = track as Record<string, unknown>;
            if (typeof record.audioAssetId === "string") trackFileIds.push(record.audioAssetId);
            if (typeof record.id === "string") trackFileIds.push(record.id);
          }
        }
      } catch {
        // An unparsable library still gets the orphaned-upload sweep.
      }
      await audioDb.clearMusicAssets(trackFileIds);
    },
  },
  reading: {
    keys: [
      storageKeys.readingStore,
      storageKeys.readingCoReadingStore,
      storageKeys.readingAnalysisStore,
      storageKeys.readingStoryStore,
      storageKeys.readingCoStoryStore,
    ],
    // The metadata store is shared with characters/messages/moments/
    // settings/semantic index; only Reading-owned keys may be removed.
    clearBinary: () => readingAssetDb.clearReadingData(),
  },
  cinema: {
    keys: [storageKeys.cinemaStore],
    clearBinary: () => cinemaAssetDb.clearAll(),
  },
  offline: {
    keys: [storageKeys.offlineStories, "offline_custom_style_presets", ...CANONICAL_MEMORY_STORAGE_KEYS],
    prefixes: ["phone_memory_", "phone_character_memory_"],
    clearBinary: async () => {
      await clearCanonicalMemoryIndexes();
      await offlineStoryDb.clearAll();
      await offlineStoryEntryDb.clearAll();
      await clearOrphanedSharedAssets();
    },
  },
  forum: {
    prefixes: ["phone_forum_"],
  },
  memory: {
    keys: [...CANONICAL_MEMORY_STORAGE_KEYS],
    prefixes: ["phone_memory_", "phone_character_memory_"],
    clearBinary: clearCanonicalMemoryIndexes,
  },
  relationshipNetwork: {
    prefixes: ["phone_relationship_network_"],
  },
  characterPhone: {
    keys: [
      storageKeys.characterPhones,
      storageKeys.characterPhonesIndexV2,
      storageKeys.characterPhoneOneTimeCleanup,
      storageKeys.characterPhoneIsolationRepair,
    ],
    prefixes: ["phone_character_phone_v2_"],
    clearBinary: async () => {
      await characterPhoneDb.clearAll();
      await clearOrphanedSharedAssets();
    },
  },
  now: {
    keys: [storageKeys.nowStore],
  },
  sms: {
    keys: [storageKeys.smsStore],
  },
  // Images are shared by chat, moments and generated content.  There is no
  // safe app-specific binary store to wipe here; the deletion action removes
  // only this app's local album-widget metadata.  Shared orphan cleanup is
  // deliberately left to the explicit cache-cleaning action.
  gallery: {
    prefixes: ["album_widget_photos_"],
    clearBinary: clearOrphanedSharedAssets,
  },
  mcp: {
    keys: [storageKeys.mcpServers, storageKeys.mcpPolicy, storageKeys.mcpResearchSeed, storageKeys.mcpHotSearchSeed, storageKeys.mcpYowwSeed],
  },
};

/** Explicit whitelist keys for one app (prefix matches resolve at deletion time). */
export function getUserDataManifestKeys(appId: UserDataAppId): readonly string[] {
  return USER_DATA_MANIFEST[appId]?.keys || [];
}

function collectKeys(manifest: DataManifest): string[] {
  if (!getLocalStorage()) return [];
  const keys = new Set(manifest.keys || []);
  for (const key of listLocalStorageKeys()) {
    if ((manifest.prefixes || []).some((prefix) => key.startsWith(prefix))) keys.add(key);
  }
  return [...keys];
}

interface UserDataDeletionResult {
  apps: UserDataAppId[];
  removedKeys: string[];
  failedKeys: string[];
}

/**
 * Emitted after an app-scoped deletion completes. The root app listens for
 * this event to discard its in-memory snapshots and keep the settings page
 * interactive while the cleared apps are remounted on their next visit.
 * Keeping the reset in-process avoids a full page reload, which can leave an
 * embedded mobile browser showing only the wallpaper while its lazy chunks
 * are still being restored.
 */
export const USER_DATA_RESET_EVENT = "fanfanji-user-data-reset";

export async function deleteSelectedUserAppData(appIds: readonly UserDataAppId[]): Promise<UserDataDeletionResult> {
  const selected = [...new Set(appIds)].filter((id): id is UserDataAppId => Boolean(USER_DATA_MANIFEST[id]));
  const removedKeys: string[] = [];
  const failedKeys: string[] = [];
  const keys = new Set<string>();
  const clearers: Array<(readKey: (key: string) => string | null) => Promise<void>> = [];
  selected.forEach((id) => {
    const manifest = USER_DATA_MANIFEST[id];
    collectKeys(manifest).forEach((key) => keys.add(key));
    if (manifest.clearBinary) clearers.push(manifest.clearBinary);
  });
  const snapshot = new Map<string, string | null>();
  const storage = getLocalStorage();
  keys.forEach((key) => snapshot.set(key, storage?.getItem(key) ?? null));
  keys.forEach((key) => (remove(key).success ? removedKeys.push(key) : failedKeys.push(key)));
  // Run binary clearers serially.  Several selected apps can share the same
  // orphan scan, and serializing it avoids two IndexedDB cleanup transactions
  // racing to remove the same unreferenced asset.
  for (const clear of clearers) await clear((key) => snapshot.get(key) ?? null);
  return { apps: selected, removedKeys, failedKeys };
}

interface UserDataAppUsage {
  appId: UserDataAppId;
  bytes: number;
  keys: number;
}

export function getUserDataAppUsage(): UserDataAppUsage[] {
  const storage = getLocalStorage();
  return USER_DATA_APP_OPTIONS.map((option) => {
    const manifest = USER_DATA_MANIFEST[option.id];
    if (!storage) return { appId: option.id, bytes: 0, keys: 0 };
    return collectKeys(manifest).reduce<UserDataAppUsage>((usage, key) => {
      const value = storage.getItem(key) || "";
      return { appId: option.id, bytes: usage.bytes + (key.length + value.length) * 2, keys: usage.keys + 1 };
    }, { appId: option.id, bytes: 0, keys: 0 });
  });
}

export function getUserDataAppOption(appId: UserDataAppId): UserDataAppOption {
  return USER_DATA_APP_OPTIONS.find((option) => option.id === appId) || USER_DATA_APP_OPTIONS[0];
}
