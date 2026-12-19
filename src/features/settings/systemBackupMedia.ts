import { audioDb } from "../../core/storage/audioDb";
import { cinemaAssetDb } from "../../core/storage/cinemaAssetDb";
import { fontAssetDb } from "../../core/storage/fontAssetDb";
import { imageAssetDb } from "../../core/storage/imageAssetDb";
import { readingAssetDb } from "../../core/storage/readingAssetDb";
import { stickerDb } from "../../core/storage/stickerDb";
import { isThumbnailAssetId } from "../../core/storage/imageThumbnail";
import type { StickerGroup } from "../../types";

/**
 * Binary media section of the system backup envelope.
 *
 * Full backups carry every Blob asset store (stickers, chat/moment/album
 * images, music + TTS audio, covers, fonts, cinema files, reading books and
 * covers) as base64 so assetId references in the structured data resolve
 * after restore. Light backups never include media. Backups written before
 * this section existed have no `media` field; restoring them leaves the
 * target device's media untouched instead of wiping it.
 *
 * Derived thumbnails (`thumb:` keys in the image store) are rebuildable and
 * deliberately excluded.
 */
export interface SystemBackupMediaEntry {
  id: string;
  mimeType?: string;
  /** Base64 payload; absent for metadata-only entries (sticker groups). */
  data?: string;
  /** Store-specific metadata (sticker group, cinema/reading record fields). */
  meta?: Record<string, unknown>;
}

export interface SystemBackupMedia {
  version: 1;
  stores: Record<string, SystemBackupMediaEntry[]>;
}

export const SYSTEM_BACKUP_MEDIA_STORES = [
  "sticker-groups",
  "sticker-images",
  "image-assets",
  "audio-tracks",
  "audio-covers",
  "fonts",
  "cinema-assets",
  "reading-assets",
  "reading-covers",
] as const;

export type SystemBackupMediaProgress = (done: number, total: number, label: string) => void;

const YIELD_EVERY_BYTES = 4 * 1024 * 1024;

function yieldToUi(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

export async function blobToBase64(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = "";
  const chunkSize = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize));
    if (offset > 0 && offset % YIELD_EVERY_BYTES < chunkSize) await yieldToUi();
  }
  return btoa(binary);
}

export function base64ToBlob(data: string, mimeType?: string): Blob {
  const binary = atob(data);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return new Blob([bytes], { type: mimeType || "application/octet-stream" });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

const BASE64_PATTERN = /^[A-Za-z0-9+/]*={0,2}$/;

/** Validates an untrusted media section from a backup file. */
export function parseSystemBackupMedia(value: unknown): SystemBackupMedia {
  if (!isRecord(value) || value.version !== 1 || !isRecord(value.stores)) {
    throw new Error("备份中的媒体数据格式无效！");
  }
  const stores: Record<string, SystemBackupMediaEntry[]> = {};
  for (const [store, entries] of Object.entries(value.stores)) {
    if (!(SYSTEM_BACKUP_MEDIA_STORES as readonly string[]).includes(store) || !Array.isArray(entries)) {
      throw new Error("备份中的媒体数据格式无效！");
    }
    stores[store] = entries.map((entry) => {
      if (!isRecord(entry) || typeof entry.id !== "string" || !entry.id) {
        throw new Error("备份中的媒体数据格式无效！");
      }
      if (entry.data !== undefined && (typeof entry.data !== "string" || !BASE64_PATTERN.test(entry.data))) {
        throw new Error("备份中的媒体数据格式无效！");
      }
      if (entry.mimeType !== undefined && typeof entry.mimeType !== "string") {
        throw new Error("备份中的媒体数据格式无效！");
      }
      if (entry.meta !== undefined && !isRecord(entry.meta)) {
        throw new Error("备份中的媒体数据格式无效！");
      }
      return {
        id: entry.id,
        ...(typeof entry.mimeType === "string" && entry.mimeType ? { mimeType: entry.mimeType } : {}),
        ...(typeof entry.data === "string" ? { data: entry.data } : {}),
        ...(isRecord(entry.meta) ? { meta: entry.meta } : {}),
      };
    });
  }
  return { version: 1, stores };
}

export function countSystemBackupMedia(media: SystemBackupMedia | undefined): { entries: number; bytes: number } {
  if (!media) return { entries: 0, bytes: 0 };
  let entries = 0;
  let bytes = 0;
  for (const list of Object.values(media.stores)) {
    entries += list.length;
    for (const entry of list) bytes += Math.floor((entry.data?.length || 0) * 3 / 4);
  }
  return { entries, bytes };
}

interface CollectedEntry {
  id: string;
  blob?: Blob;
  meta?: Record<string, unknown>;
}

async function collectStores(): Promise<Array<[string, CollectedEntry[]]>> {
  const [groups, stickerImages, images, tracks, covers, fonts, cinema, readingAssets, readingCovers] = await Promise.all([
    stickerDb.getRawGroups(),
    stickerDb.listStickerImages(),
    imageAssetDb.listImages(),
    audioDb.listTrackFiles(),
    audioDb.listTrackCovers(),
    fontAssetDb.listFonts(),
    cinemaAssetDb.listAll(),
    readingAssetDb.listAssets(),
    readingAssetDb.listCovers(),
  ]);
  return [
    ["sticker-groups", groups.map((group) => ({ id: group.id, meta: group as unknown as Record<string, unknown> }))],
    ["sticker-images", stickerImages],
    ["image-assets", images.filter((image) => !isThumbnailAssetId(image.id))],
    ["audio-tracks", tracks],
    ["audio-covers", covers],
    ["fonts", fonts],
    ["cinema-assets", cinema.map((asset) => ({
      id: asset.assetId,
      blob: asset.blob,
      meta: { kind: asset.kind, createdAt: asset.createdAt, byteLength: asset.byteLength },
    }))],
    ["reading-assets", readingAssets.map((asset) => ({
      id: asset.assetId,
      blob: asset.blob,
      meta: {
        userIdentityId: asset.userIdentityId,
        bookId: asset.bookId,
        contentHash: asset.contentHash,
        byteLength: asset.byteLength,
        createdAt: asset.createdAt,
      },
    }))],
    ["reading-covers", readingCovers],
  ];
}

/** Reads every binary asset store into the backup media section. */
export async function collectSystemBackupMedia(onProgress?: SystemBackupMediaProgress): Promise<SystemBackupMedia> {
  const collected = await collectStores();
  const total = collected.reduce((sum, [, entries]) => sum + entries.length, 0);
  const stores: Record<string, SystemBackupMediaEntry[]> = {};
  let done = 0;
  for (const [store, entries] of collected) {
    const encoded: SystemBackupMediaEntry[] = [];
    for (const entry of entries) {
      encoded.push({
        id: entry.id,
        ...(entry.blob ? { mimeType: entry.blob.type || "application/octet-stream", data: await blobToBase64(entry.blob) } : {}),
        ...(isRecord(entry.meta) ? { meta: entry.meta } : {}),
      });
      done += 1;
      onProgress?.(done, total, store);
      if (done % 20 === 0) await yieldToUi();
    }
    stores[store] = encoded;
  }
  return { version: 1, stores };
}

function entryBlob(entry: SystemBackupMediaEntry): Blob {
  if (typeof entry.data !== "string") throw new Error(`备份媒体 ${entry.id} 缺少数据`);
  return base64ToBlob(entry.data, entry.mimeType);
}

/**
 * Replaces every binary asset store with the backup's media section.
 * Stores absent from the section are cleared too: a full backup is a
 * complete snapshot, so media deleted before export must not resurrect
 * from the target device. Callers snapshot first for rollback.
 */
export async function restoreSystemBackupMedia(
  media: SystemBackupMedia,
  onProgress?: SystemBackupMediaProgress,
): Promise<void> {
  const total = Object.values(media.stores).reduce((sum, entries) => sum + entries.length, 0);
  let done = 0;
  const step = async (store: string) => {
    done += 1;
    onProgress?.(done, total, store);
    if (done % 20 === 0) await yieldToUi();
  };
  const entriesOf = (store: string) => media.stores[store] ?? [];

  await stickerDb.clearAll();
  for (const entry of entriesOf("sticker-groups")) {
    if (!entry.meta) throw new Error(`备份媒体 ${entry.id} 缺少分组数据`);
    await stickerDb.saveGroup(entry.meta as unknown as StickerGroup);
    await step("sticker-groups");
  }
  for (const entry of entriesOf("sticker-images")) {
    await stickerDb.saveStickerImage(entry.id, entryBlob(entry));
    await step("sticker-images");
  }

  await imageAssetDb.clearAll();
  for (const entry of entriesOf("image-assets")) {
    await imageAssetDb.saveImage(entry.id, entryBlob(entry));
    await step("image-assets");
  }

  await audioDb.clearAll();
  for (const entry of entriesOf("audio-tracks")) {
    await audioDb.saveTrackFile(entry.id, entryBlob(entry));
    await step("audio-tracks");
  }
  for (const entry of entriesOf("audio-covers")) {
    await audioDb.saveTrackCover(entry.id, entryBlob(entry));
    await step("audio-covers");
  }

  await fontAssetDb.clearAll();
  for (const entry of entriesOf("fonts")) {
    await fontAssetDb.saveFont(entry.id, entryBlob(entry));
    await step("fonts");
  }

  await cinemaAssetDb.clearAll();
  for (const entry of entriesOf("cinema-assets")) {
    const kind = entry.meta?.kind;
    if (kind !== "video" && kind !== "subtitle" && kind !== "frame") {
      throw new Error(`备份媒体 ${entry.id} 的影视类型无效`);
    }
    await cinemaAssetDb.save({
      assetId: entry.id,
      kind,
      blob: entryBlob(entry),
      createdAt: typeof entry.meta?.createdAt === "number" ? entry.meta.createdAt : undefined,
    });
    await step("cinema-assets");
  }

  await readingAssetDb.clearBookAssets();
  for (const entry of entriesOf("reading-assets")) {
    const meta = entry.meta ?? {};
    const blob = entryBlob(entry);
    await readingAssetDb.save({
      assetId: entry.id,
      userIdentityId: String(meta.userIdentityId || ""),
      bookId: String(meta.bookId || ""),
      contentHash: String(meta.contentHash || ""),
      mimeType: entry.mimeType || "application/octet-stream",
      byteLength: typeof meta.byteLength === "number" ? meta.byteLength : blob.size,
      blob,
      createdAt: typeof meta.createdAt === "number" ? meta.createdAt : 0,
    });
    await step("reading-assets");
  }
  for (const entry of entriesOf("reading-covers")) {
    await readingAssetDb.saveCover(entry.id, entryBlob(entry));
    await step("reading-covers");
  }
}
