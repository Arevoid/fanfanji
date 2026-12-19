import { imageAssetDb } from "./imageAssetDb";
import { createThumbnailBlob } from "./mediaCompression";

/**
 * Derived album thumbnails live in the same image store under a versioned
 * prefix (`thumb:v1:320:<assetId>`), so no IndexedDB schema upgrade is
 * needed. They are rebuildable cache: backup export excludes them, orphan
 * cleanup treats them as referenced while their original is, and deleting
 * or overwriting an original invalidates its thumbnail (see imageAssetDb).
 */
export const THUMBNAIL_MAX_EDGE = 320;
const THUMBNAIL_PREFIX = `thumb:v1:${THUMBNAIL_MAX_EDGE}:`;
/** Originals at or below this size are cheap enough to render directly. */
export const THUMBNAIL_SKIP_BYTES = 60 * 1024;

export function thumbnailAssetId(assetId: string): string {
  return `${THUMBNAIL_PREFIX}${assetId}`;
}

export function isThumbnailAssetId(id: string): boolean {
  return id.startsWith("thumb:");
}

export function thumbnailSourceAssetId(id: string): string | null {
  if (!id.startsWith(THUMBNAIL_PREFIX)) return null;
  return id.slice(THUMBNAIL_PREFIX.length) || null;
}

type ThumbnailCreator = (blob: Blob) => Promise<Blob | null>;

const inFlight = new Map<string, Promise<Blob | null>>();
let activeGenerations = 0;
const MAX_CONCURRENT_GENERATIONS = 2;
const waiters: Array<() => void> = [];

async function withGenerationSlot<T>(task: () => Promise<T>): Promise<T> {
  if (activeGenerations >= MAX_CONCURRENT_GENERATIONS) {
    await new Promise<void>((resolve) => waiters.push(resolve));
  }
  activeGenerations += 1;
  try {
    return await task();
  } finally {
    activeGenerations -= 1;
    waiters.shift()?.();
  }
}

/**
 * Returns a small thumbnail Blob for an image asset, generating and caching
 * it on first use. Returns null when the original should be rendered
 * directly (already small, GIF/SVG, undecodable, or generation failed);
 * failures never lose the original.
 */
export async function getOrCreateThumbnail(
  assetId: string,
  create: ThumbnailCreator = (blob) => createThumbnailBlob(blob, THUMBNAIL_MAX_EDGE),
): Promise<Blob | null> {
  if (!assetId || isThumbnailAssetId(assetId)) return null;
  const cached = await imageAssetDb.getImage(thumbnailAssetId(assetId)).catch(() => null);
  if (cached) return cached;
  const pending = inFlight.get(assetId);
  if (pending) return pending;
  const task = withGenerationSlot(async () => {
    const original = await imageAssetDb.getImage(assetId).catch(() => null);
    if (!original || original.size <= THUMBNAIL_SKIP_BYTES) return null;
    const thumbnail = await create(original).catch(() => null);
    if (!thumbnail || thumbnail.size >= original.size) return null;
    await imageAssetDb.saveImage(thumbnailAssetId(assetId), thumbnail).catch(() => undefined);
    return thumbnail;
  }).finally(() => {
    inFlight.delete(assetId);
  });
  inFlight.set(assetId, task);
  return task;
}
