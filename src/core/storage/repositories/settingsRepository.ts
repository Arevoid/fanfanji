import type { UserSettings, UserSettingsUpdate } from "../../../types";
import { findPrimaryIdentityForIdentity } from "../../../domain/relationship/characterRelationship";
import { readJson, writeJson } from "../storageAdapter";
import { storageKeys } from "../storageKeys";
import type { StorageResult, StorageWriteResult } from "../storageTypes";
import { readingAssetDb } from "../readingAssetDb";
import { notifyStorageWriteFailure, registerPendingStorageFlush, storageWriteErrorKind } from "../storageDurability";
import {
  applySettingsAssetOverlay,
  loadSettingsAssetOverlay,
  restoreSettingsAssetOverlay,
  saveSettingsAssetOverlay,
  SETTINGS_CUSTOM_ICONS_ASSET_ID,
  SETTINGS_WALLPAPER_ASSET_ID,
} from "../settingsAssetRepository";
export { applySettingsAssetOverlay, loadSettingsAssetOverlay } from "../settingsAssetRepository";

type SettingsRecord = Record<string, unknown>;

/**
 * A deliberately small IndexedDB fallback for profile edits and asset
 * references when the legacy monolithic phone_settings value has reached
 * localStorage quota. It never contains API credentials or image bytes.
 */
export interface SettingsDurableOverlay {
  version: 1;
  identities?: UserSettings["identities"];
  activeIdentityId?: string;
  name?: string;
  avatar?: string;
  signature?: string;
  bio?: string;
  chatEnterKeyNewline?: boolean;
  wallpaper?: string;
  wallpaperSource?: UserSettings["wallpaperSource"];
  wallpaperAssetId?: UserSettings["wallpaperAssetId"];
  customIcons?: UserSettings["customIcons"];
  customIconsAssetId?: UserSettings["customIconsAssetId"];
}

export const SETTINGS_DURABLE_OVERLAY_KEY = "user-settings-durable-overlay-v1";
let settingsOverlayWriteChain: Promise<void> = Promise.resolve();
let settingsOverlayHydrated = false;
const SETTINGS_OVERLAY_FIELDS = new Set([
  "identities",
  "activeIdentityId",
  "name",
  "avatar",
  "signature",
  "bio",
  "chatEnterKeyNewline",
]);

const buildSettingsDurableOverlay = (settings: UserSettings): SettingsDurableOverlay => ({
  version: 1,
  identities: settings.identities,
  activeIdentityId: settings.activeIdentityId,
  name: settings.name,
  avatar: settings.avatar,
  signature: settings.signature,
  bio: settings.bio,
  chatEnterKeyNewline: settings.chatEnterKeyNewline,
  // Data stays in the separate asset overlay. Only small clearing values and
  // stable asset IDs are allowed in this fallback record.
  ...(settings.wallpaperAssetId === SETTINGS_WALLPAPER_ASSET_ID || settings.wallpaper === ""
    ? { wallpaper: settings.wallpaper }
    : {}),
  ...(settings.wallpaperSource !== undefined ? { wallpaperSource: settings.wallpaperSource } : {}),
  ...(settings.wallpaperAssetId !== undefined ? { wallpaperAssetId: settings.wallpaperAssetId } : {}),
  ...(settings.customIconsAssetId !== SETTINGS_CUSTOM_ICONS_ASSET_ID && Object.keys(settings.customIcons).length === 0
    ? { customIcons: settings.customIcons }
    : {}),
  ...(settings.customIconsAssetId !== undefined ? { customIconsAssetId: settings.customIconsAssetId } : {}),
});

/**
 * Keep large user-selected images out of the legacy monolithic localStorage
 * record. The in-memory settings object intentionally still contains the data
 * URLs so existing renderers remain synchronous; only the persisted copy is
 * reduced to stable IndexedDB references.
 */
function toPersistedSettings(settings: UserSettings): UserSettings {
  return {
    ...settings,
    ...(settings.wallpaperAssetId === SETTINGS_WALLPAPER_ASSET_ID ? { wallpaper: "" } : {}),
    ...(settings.customIconsAssetId === SETTINGS_CUSTOM_ICONS_ASSET_ID ? { customIcons: {} } : {}),
  };
}

const hasOnlyDurableOverlayChanges = (settings: UserSettings): boolean => {
  const previous = readJson<unknown>(storageKeys.settings, null);
  if (!previous.found || !previous.valid || !isRecord(previous.value)) return false;
  const currentRecord = settings as unknown as SettingsRecord;
  const previousRecord = previous.value;
  const allowedFields = new Set(SETTINGS_OVERLAY_FIELDS);
  if (settings.wallpaperAssetId === SETTINGS_WALLPAPER_ASSET_ID
    || (settings.wallpaperAssetId == null && settings.wallpaper === "")) {
    allowedFields.add("wallpaper");
    allowedFields.add("wallpaperSource");
    allowedFields.add("wallpaperAssetId");
  }
  if (settings.customIconsAssetId === SETTINGS_CUSTOM_ICONS_ASSET_ID
    || (settings.customIconsAssetId == null && Object.keys(settings.customIcons).length === 0)) {
    allowedFields.add("customIcons");
    allowedFields.add("customIconsAssetId");
  }
  const keys = new Set([...Object.keys(currentRecord), ...Object.keys(previousRecord)]);
  return [...keys].every((key) => allowedFields.has(key)
    || JSON.stringify(currentRecord[key]) === JSON.stringify(previousRecord[key]));
};

/** Latest overlay operation not yet confirmed durable; retried on flush. */
let pendingSettingsOverlayWrite: (() => Promise<void>) | null = null;

const enqueueSettingsOverlayWrite = (operation: () => Promise<void>): void => {
  pendingSettingsOverlayWrite = operation;
  settingsOverlayWriteChain = settingsOverlayWriteChain
    .catch(() => undefined)
    .then(operation)
    .then(() => {
      if (pendingSettingsOverlayWrite === operation) pendingSettingsOverlayWrite = null;
    })
    .catch((error) => {
      // The overlay is the only durable copy when localStorage quota forced
      // the fallback (or a stale overlay resurrects old profile fields when
      // its deletion fails), so report it and retain the operation for the
      // next flush instead of silently dropping it.
      console.warn("[settings] Durable profile fallback was unavailable.", error);
      if (pendingSettingsOverlayWrite === operation) {
        notifyStorageWriteFailure(SETTINGS_DURABLE_OVERLAY_KEY, storageWriteErrorKind(error), "indexeddb");
      }
    });
};

/** Awaits queued overlay writes and retries a retained failed one once. */
export async function flushSettingsOverlayWrites(): Promise<StorageWriteResult> {
  await settingsOverlayWriteChain;
  if (!pendingSettingsOverlayWrite) return { success: true };
  enqueueSettingsOverlayWrite(pendingSettingsOverlayWrite);
  await settingsOverlayWriteChain;
  return pendingSettingsOverlayWrite ? { success: false, error: "write" } : { success: true };
}

registerPendingStorageFlush(async () => {
  if (pendingSettingsOverlayWrite) await flushSettingsOverlayWrites();
});

/** Loads the quota fallback written by saveSettings, if IndexedDB is usable. */
export async function loadSettingsDurableOverlay(): Promise<SettingsDurableOverlay | null> {
  if (typeof indexedDB === "undefined") return null;
  await settingsOverlayWriteChain;
  try {
    const value = await readingAssetDb.loadMetadataValue<SettingsDurableOverlay>(SETTINGS_DURABLE_OVERLAY_KEY);
    settingsOverlayHydrated = true;
    if (!value || value.version !== 1 || typeof value !== "object") return null;
    return value;
  } catch (error) {
    console.warn("[settings] Failed to load durable profile fallback.", error);
    return null;
  }
}

/** Applies only small profile, keyboard, and asset-reference fallback fields. */
export function applySettingsDurableOverlay(settings: UserSettings, overlay: SettingsDurableOverlay): UserSettings {
  if (overlay.version !== 1) return settings;
  return {
    ...settings,
    ...(overlay.identities ? { identities: overlay.identities } : {}),
    ...(overlay.activeIdentityId ? { activeIdentityId: overlay.activeIdentityId } : {}),
    ...(overlay.name !== undefined ? { name: overlay.name } : {}),
    ...(overlay.avatar !== undefined ? { avatar: overlay.avatar } : {}),
    ...(overlay.signature !== undefined ? { signature: overlay.signature } : {}),
    ...(overlay.bio !== undefined ? { bio: overlay.bio } : {}),
    ...(overlay.chatEnterKeyNewline !== undefined ? { chatEnterKeyNewline: overlay.chatEnterKeyNewline } : {}),
    ...(Object.hasOwn(overlay, "wallpaper") ? { wallpaper: overlay.wallpaper || "" } : {}),
    ...(Object.hasOwn(overlay, "wallpaperSource") ? { wallpaperSource: overlay.wallpaperSource } : {}),
    ...(Object.hasOwn(overlay, "wallpaperAssetId") ? { wallpaperAssetId: overlay.wallpaperAssetId } : {}),
    ...(overlay.customIcons ? { customIcons: overlay.customIcons } : {}),
    ...(Object.hasOwn(overlay, "customIconsAssetId") ? { customIconsAssetId: overlay.customIconsAssetId } : {}),
  };
}

/**
 * Hydrates settings references before the corresponding asset bytes. The
 * reference overlay can be the only persisted copy when localStorage is full,
 * so loading asset bytes first may otherwise skip them permanently at startup.
 */
export async function hydrateSettingsOverlays(
  getCurrentSettings: () => UserSettings,
  applyHydratedSettings: (settings: UserSettings) => void,
): Promise<void> {
  const [durableOverlay, assetOverlay] = await Promise.all([
    loadSettingsDurableOverlay(),
    loadSettingsAssetOverlay(),
  ]);
  const currentSettings = getCurrentSettings();
  let withReferences = durableOverlay
    ? applySettingsDurableOverlay(currentSettings, durableOverlay)
    : currentSettings;
  let hydratedAssetOverlay = assetOverlay;

  // Older releases kept uploaded wallpaper and app-icon data URLs inside the
  // monolithic localStorage settings record. Move those legacy assets through
  // the existing asset store before the first paint, then compact the settings
  // record so unrelated edits (including API presets) can still be persisted
  // when the browser's localStorage quota is tight. Credentials remain only in
  // the existing settings record and are never copied into IndexedDB.
  const isImageDataUrl = (value: unknown): value is string =>
    typeof value === "string" && /^data:image\/[a-z0-9.+-]+;base64,/i.test(value);
  const hasLegacyWallpaperBytes = isImageDataUrl(currentSettings.wallpaper);
  const hasLegacyIconBytes = Object.values(currentSettings.customIcons || {}).some(isImageDataUrl);
  const legacyWallpaper = (withReferences.wallpaperAssetId !== SETTINGS_WALLPAPER_ASSET_ID
    || !hydratedAssetOverlay?.wallpaper)
    && (isImageDataUrl(withReferences.wallpaper) || isImageDataUrl(currentSettings.wallpaper))
    ? (isImageDataUrl(withReferences.wallpaper) ? withReferences.wallpaper : currentSettings.wallpaper)
    : undefined;
  const sourceCustomIcons = Object.values(withReferences.customIcons || {}).some(isImageDataUrl)
    ? withReferences.customIcons
    : currentSettings.customIcons;
  const legacyCustomIcons = (withReferences.customIconsAssetId !== SETTINGS_CUSTOM_ICONS_ASSET_ID
    || !hydratedAssetOverlay?.customIcons)
    && Object.values(sourceCustomIcons || {}).some(isImageDataUrl)
    ? sourceCustomIcons
    : undefined;

  if (legacyWallpaper || legacyCustomIcons || hasLegacyWallpaperBytes || hasLegacyIconBytes) {
    const previousAssets = hydratedAssetOverlay;
    const migratedAssets = {
      ...(previousAssets || { version: 1 as const }),
      ...(legacyWallpaper ? { wallpaper: legacyWallpaper } : {}),
      ...(legacyCustomIcons ? { customIcons: legacyCustomIcons } : {}),
    };
    const needsAssetWrite = Boolean(legacyWallpaper || legacyCustomIcons);
    try {
      if (needsAssetWrite) await saveSettingsAssetOverlay(migratedAssets);
      const migratedSettings: UserSettings = {
        ...withReferences,
        ...(legacyWallpaper ? { wallpaperAssetId: SETTINGS_WALLPAPER_ASSET_ID } : {}),
        ...(legacyCustomIcons ? { customIconsAssetId: SETTINGS_CUSTOM_ICONS_ASSET_ID } : {}),
      };
      // This migration specifically needs to compact the existing localStorage
      // record. Do not use saveSettingsAsync here: its quota fallback can report
      // success after writing only stable references to IndexedDB, leaving the
      // old base64 payload in phone_settings and the quota problem unresolved.
      const saved = writeJson(storageKeys.settings, toPersistedSettings(migratedSettings));
      if (saved.success) {
        if (settingsOverlayHydrated && typeof indexedDB !== "undefined") {
          enqueueSettingsOverlayWrite(() => readingAssetDb.deleteMetadataValue(SETTINGS_DURABLE_OVERLAY_KEY));
        }
        withReferences = migratedSettings;
        hydratedAssetOverlay = migratedAssets;
      } else {
        if (needsAssetWrite) await restoreSettingsAssetOverlay(previousAssets);
        console.warn("[settings] Legacy image assets remain in localStorage because their compact references could not be saved.");
      }
    } catch (error) {
      if (needsAssetWrite) {
        try { await restoreSettingsAssetOverlay(previousAssets); }
        catch (restoreError) { console.warn("[settings] Could not roll back an incomplete legacy asset migration.", restoreError); }
      }
      console.warn("[settings] Could not migrate legacy image assets out of localStorage.", error);
    }
  }

  const hydratedSettings = applySettingsAssetOverlay(withReferences, hydratedAssetOverlay);
  if (hydratedSettings !== currentSettings) applyHydratedSettings(hydratedSettings);
}

/** Explicitly removes a durable fallback after its values are no longer needed. */
export async function clearSettingsDurableOverlay(): Promise<void> {
  if (typeof indexedDB === "undefined") return;
  await new Promise<void>((resolve) => {
    enqueueSettingsOverlayWrite(async () => {
      try {
        await readingAssetDb.deleteMetadataValue(SETTINGS_DURABLE_OVERLAY_KEY);
      } finally {
        resolve();
      }
    });
  });
}

function isRecord(value: unknown): value is SettingsRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function mergeSettings(defaults: SettingsRecord, saved: SettingsRecord): SettingsRecord {
  const merged: SettingsRecord = { ...defaults, ...saved };

  for (const [key, defaultValue] of Object.entries(defaults)) {
    const savedValue = saved[key];
    if (isRecord(defaultValue) && isRecord(savedValue)) {
      merged[key] = mergeSettings(defaultValue, savedValue);
    }
  }

  return merged;
}

function sameIdentity(a: UserSettings["identities"] extends (infer T)[] | undefined ? T : never, b: UserSettings["identities"] extends (infer T)[] | undefined ? T : never): boolean {
  return a.id === b.id
    && a.name === b.name
    && a.avatar === b.avatar
    && a.signature === b.signature
    && a.bio === b.bio
    && a.kind === b.kind
    && a.rootIdentityId === b.rootIdentityId
    && a.parentIdentityId === b.parentIdentityId
    && a.archived === b.archived
    && a.sortOrder === b.sortOrder;
}

// Version 2 makes active-identity recovery archive-aware. It is a
// non-destructive migration: archived records and all of their IDs remain in
// place; only the active pointer is moved when it points at an archived record
// and another usable identity exists.
const IDENTITY_DATA_VERSION = 2;

/** Repairs legacy identity records without guessing or rewriting user profile text. */
export function normalizeIdentitySettings(settings: UserSettings): { settings: UserSettings; changed: boolean } {
  const identities = settings.identities;
  if (!identities || identities.length === 0) {
    const legacyPrimary = {
      id: "identity-1",
      name: settings.name || "",
      avatar: settings.avatar || "",
      signature: settings.signature || "",
      bio: settings.bio || "",
      kind: "primary" as const,
      rootIdentityId: "identity-1",
      sortOrder: 0,
    };
    return {
      settings: {
        ...settings,
        identities: [legacyPrimary],
        identityDataVersion: Math.max(IDENTITY_DATA_VERSION, Number(settings.identityDataVersion) || 0),
        activeIdentityId: "identity-1",
      },
      changed: true,
    };
  }

  const usedIds = new Set<string>();
  let changed = (Number(settings.identityDataVersion) || 0) < IDENTITY_DATA_VERSION;
  const idNormalizedIdentities = identities.map((identity, index) => {
    let id = typeof identity.id === "string" && identity.id.trim() ? identity.id : `identity-${index + 1}`;
    if (usedIds.has(id)) {
      let repairIndex = index + 1;
      do {
        id = `identity-repaired-${repairIndex}`;
        repairIndex += 1;
      } while (usedIds.has(id));
    }
    usedIds.add(id);
    return id === identity.id ? identity : { ...identity, id };
  });

  const identityIds = new Set(idNormalizedIdentities.map((identity) => identity.id));
  const rootById = new Map<string, string>();
  const resolveRoot = (identityId: string, seen = new Set<string>()): string => {
    const cached = rootById.get(identityId);
    if (cached) return cached;
    if (seen.has(identityId)) return identityId;
    seen.add(identityId);
    const identity = idNormalizedIdentities.find((item) => item.id === identityId);
    if (!identity || identity.kind !== "alias") {
      rootById.set(identityId, identityId);
      return identityId;
    }
    const parentId = identity.parentIdentityId && identityIds.has(identity.parentIdentityId)
      ? identity.parentIdentityId
      : identityId;
    const rootId = parentId === identityId ? identityId : resolveRoot(parentId, seen);
    rootById.set(identityId, rootId);
    return rootId;
  };

  const normalizedIdentities = idNormalizedIdentities.map((identity, index) => {
    // Unknown legacy kinds are treated as primary rather than hidden from the
    // main persona list. Only the explicit alias marker keeps its old meaning.
    const kind = identity.kind === "alias" ? "alias" : "primary";
    // Legacy aliases without an explicit parent remain their own root. This is
    // deliberately conservative: it preserves boundaries instead of guessing
    // ownership from a shared name, avatar, or profile text.
    const parentIdentityId = kind === "alias"
      && identity.parentIdentityId
      && identityIds.has(identity.parentIdentityId)
      && identity.parentIdentityId !== identity.id
      ? identity.parentIdentityId
      : undefined;
    const normalized: typeof identity = {
      ...identity,
      kind,
      rootIdentityId: resolveRoot(identity.id),
      ...(parentIdentityId ? { parentIdentityId } : { parentIdentityId: undefined }),
      sortOrder: Number.isFinite(identity.sortOrder) ? identity.sortOrder : index,
    };
    if (!sameIdentity(normalized, identity)) changed = true;
    return normalized;
  });

  const requestedActiveId = settings.activeIdentityId || "identity-1";
  const activeIdentity = normalizedIdentities.find((identity) => identity.id === requestedActiveId && !identity.archived)
    || normalizedIdentities.find((identity) => identity.id === "identity-1" && !identity.archived)
    || normalizedIdentities.find((identity) => !identity.archived)
    // If an imported/legacy backup archived every identity, preserve the
    // current pointer rather than silently unarchiving or deleting anything.
    || normalizedIdentities.find((identity) => identity.id === requestedActiveId)
    || normalizedIdentities[0];
  const primaryIdentity = findPrimaryIdentityForIdentity(activeIdentity.id, normalizedIdentities) || activeIdentity;
  if (activeIdentity.id !== settings.activeIdentityId
    || settings.name !== primaryIdentity.name
    || settings.avatar !== primaryIdentity.avatar
    || settings.signature !== primaryIdentity.signature
    || settings.bio !== primaryIdentity.bio) {
    changed = true;
  }

  return {
    settings: {
      ...settings,
      identities: normalizedIdentities,
      identityDataVersion: Math.max(IDENTITY_DATA_VERSION, Number(settings.identityDataVersion) || 0),
      activeIdentityId: activeIdentity.id,
      // Legacy top-level profile fields represent the selected主人设. They
      // must remain stable when a child alias becomes the active chat identity.
      name: primaryIdentity.name,
      avatar: primaryIdentity.avatar,
      signature: primaryIdentity.signature,
      bio: primaryIdentity.bio,
    },
    changed,
  };
}

export function loadSettings(defaultSettings: UserSettings): StorageResult<UserSettings> {
  const result = readJson<unknown>(storageKeys.settings, defaultSettings);
  if (!result.found || !result.valid) {
    return { ...result, value: defaultSettings };
  }

  if (!isRecord(result.value)) {
    console.warn("[storage] Invalid settings shape. The original value was left untouched.");
    return { value: defaultSettings, found: true, valid: false, error: "parse" };
  }

  const mergedSettings = mergeSettings(defaultSettings as unknown as SettingsRecord, result.value) as unknown as UserSettings;
  const normalized = normalizeIdentitySettings(mergedSettings);
  if (normalized.changed) {
    const repaired = writeJson(storageKeys.settings, normalized.settings);
    if (!repaired.success) {
      console.warn("[storage] Could not persist repaired identity settings.");
    }
  }

  return {
    value: normalized.settings,
    found: true,
    valid: true,
  };
}

export function saveSettings(settings: UserSettings): StorageWriteResult {
  const persistedSettings = toPersistedSettings(settings);
  const result = writeJson(storageKeys.settings, persistedSettings);
  if (result.success) {
    // Once startup has inspected the fallback, a later successful monolithic
    // save supersedes it. Queue the removal behind any pending overlay write.
    if (settingsOverlayHydrated && typeof indexedDB !== "undefined") {
      enqueueSettingsOverlayWrite(() => readingAssetDb.deleteMetadataValue(SETTINGS_DURABLE_OVERLAY_KEY));
    }
    return result;
  }

  // Keep the existing monolithic localStorage record as the source of truth
  // whenever it fits. If a large legacy settings object has exhausted quota,
  // queue only scoped profile fields or references to assets already persisted
  // separately in IndexedDB.
  if ((result.error === "quota" || result.error === "unavailable")
    && typeof indexedDB !== "undefined"
    && hasOnlyDurableOverlayChanges(persistedSettings)) {
    enqueueSettingsOverlayWrite(() => readingAssetDb.saveMetadataValue(
      SETTINGS_DURABLE_OVERLAY_KEY,
      buildSettingsDurableOverlay(persistedSettings),
    ));
    return { success: true };
  }
  return result;
}

/**
 * Asset uploads use an awaited variant so the UI does not report success
 * until a quota fallback (when needed) has committed to IndexedDB.
 */
export async function saveSettingsAsync(settings: UserSettings): Promise<StorageWriteResult> {
  const persistedSettings = toPersistedSettings(settings);
  const result = writeJson(storageKeys.settings, persistedSettings);
  if (result.success) {
    if (settingsOverlayHydrated && typeof indexedDB !== "undefined") {
      enqueueSettingsOverlayWrite(() => readingAssetDb.deleteMetadataValue(SETTINGS_DURABLE_OVERLAY_KEY));
    }
    return result;
  }

  if ((result.error === "quota" || result.error === "unavailable")
    && typeof indexedDB !== "undefined"
    && hasOnlyDurableOverlayChanges(persistedSettings)) {
    try {
      await settingsOverlayWriteChain;
      await readingAssetDb.saveMetadataValue(
        SETTINGS_DURABLE_OVERLAY_KEY,
        buildSettingsDurableOverlay(persistedSettings),
      );
      return { success: true };
    } catch (error) {
      console.warn("[settings] Awaited durable settings fallback failed.", error);
      return { success: false, error: "write" };
    }
  }
  return result;
}

export function resolveSettingsUpdate(previous: UserSettings, update: UserSettingsUpdate): UserSettings {
  return typeof update === "function" ? update(previous) : update;
}
