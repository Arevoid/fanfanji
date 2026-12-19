import assert from "node:assert/strict";
import { indexedDB } from "fake-indexeddb";
import {
  buildSystemBackup,
  checksumPayload,
  parseSystemBackup,
  restoreSystemBackupMedia,
  stripSystemBackupApiKeys,
} from "../src/features/settings/systemBackup";
import { audioDb } from "../src/core/storage/audioDb";
import { cinemaAssetDb } from "../src/core/storage/cinemaAssetDb";
import { fontAssetDb } from "../src/core/storage/fontAssetDb";
import { imageAssetDb } from "../src/core/storage/imageAssetDb";
import { readingAssetDb } from "../src/core/storage/readingAssetDb";
import { stickerDb } from "../src/core/storage/stickerDb";

const values = new Map<string, string>();
const storage = {
  getItem: (key: string) => values.get(key) ?? null,
  setItem: (key: string, value: string) => { values.set(key, value); },
  removeItem: (key: string) => { values.delete(key); },
  key: (index: number) => [...values.keys()][index] ?? null,
  get length() { return values.size; },
} as Storage;
Object.assign(globalThis, { indexedDB, window: { localStorage: storage } });

const blobOf = (text: string, type: string) => new Blob([text], { type });
const textOf = async (blob: Blob | null) => (blob ? await blob.text() : null);

// Seed every binary asset store.
await stickerDb.saveGroup({
  id: "group-1",
  name: "测试表情",
  stickers: [
    { id: "sticker-1", name: "本地", url: "" },
    { id: "sticker-remote", name: "远程", url: "https://example.com/a.png" },
  ],
} as never);
await stickerDb.saveStickerImage("sticker-1", blobOf("sticker-bytes", "image/png"));
await imageAssetDb.saveImage("generated-image-msg-1", blobOf("chat-image", "image/webp"));
await imageAssetDb.saveImage("thumb:v1:320:generated-image-msg-1", blobOf("thumb", "image/webp"));
await audioDb.saveTrackFile("local-track-1", blobOf("music", "audio/mpeg"));
await audioDb.saveTrackFile("tts_v5:voice-1", blobOf("voice", "audio/mpeg"));
await audioDb.saveTrackCover("track-cover-1", blobOf("cover", "image/jpeg"));
await fontAssetDb.saveFont("global-custom-font", blobOf("font", "font/woff2"));
await cinemaAssetDb.save({ assetId: "cinema-video-1", kind: "video", blob: blobOf("video", "video/mp4"), createdAt: 123 });
await readingAssetDb.save({
  assetId: "book-asset-1",
  userIdentityId: "identity-1",
  bookId: "book-1",
  contentHash: "hash-1",
  mimeType: "text/plain",
  byteLength: 9,
  blob: blobOf("book-text", "text/plain"),
  createdAt: 456,
});
await readingAssetDb.saveCover("book-1", blobOf("book-cover", "image/png"));
values.set("phone_settings", JSON.stringify({ apiKey: "secret-key" }));

// Full backup carries media; thumbnails are excluded as rebuildable cache.
const progress: Array<[number, number]> = [];
const backup = await buildSystemBackup(storage, ["phone_settings"], [], false, "full", (done, total) => progress.push([done, total]));
assert.ok(backup.media, "full backup includes media section");
assert.equal(backup.media?.stores["sticker-groups"]?.length, 1);
assert.equal(backup.media?.stores["image-assets"]?.length, 1, "derived thumbnails are not backed up");
assert.equal(backup.media?.stores["audio-tracks"]?.length, 2, "music and TTS voice both travel");
assert.ok(progress.length > 0 && progress[progress.length - 1][0] === progress[progress.length - 1][1], "progress reaches total");

// Light backup has no media.
const light = await buildSystemBackup(storage, ["phone_settings"], [], false, "light");
assert.equal(light.media, undefined, "light backup excludes media");

// Checksum covers media; stripping API keys keeps media and re-signs.
const stripped = stripSystemBackupApiKeys(backup);
assert.ok(stripped.media, "key stripping preserves media");
assert.equal(stripped.checksum, checksumPayload(stripped));
assert.equal(JSON.parse(stripped.localStorage.phone_settings || "{}").apiKey, "");

// Round-trip through JSON, wipe stores, restore, verify assetIds resolve.
const parsed = parseSystemBackup(JSON.parse(JSON.stringify(backup)));
assert.equal(parsed.integrityWarning, undefined, "media backup checksum verifies");
assert.ok(parsed.media);

await stickerDb.clearAll();
await imageAssetDb.clearAll();
await audioDb.clearAll();
await fontAssetDb.clearAll();
await cinemaAssetDb.clearAll();
await readingAssetDb.clearBookAssets();
assert.equal(await imageAssetDb.getImage("generated-image-msg-1"), null);

await restoreSystemBackupMedia(parsed.media!);
const groups = await stickerDb.getRawGroups();
assert.equal(groups.length, 1);
assert.equal(groups[0].stickers.find((s) => s.id === "sticker-remote")?.url, "https://example.com/a.png");
assert.equal(await textOf(await stickerDb.getStickerImage("sticker-1")), "sticker-bytes");
assert.equal(await textOf(await imageAssetDb.getImage("generated-image-msg-1")), "chat-image");
assert.equal(await textOf(await audioDb.getTrackFile("local-track-1")), "music");
assert.equal(await textOf(await audioDb.getTrackFile("tts_v5:voice-1")), "voice");
assert.equal(await textOf(await audioDb.getTrackCover("track-cover-1")), "cover");
assert.equal(await textOf(await fontAssetDb.getFont("global-custom-font")), "font");
const cinema = await cinemaAssetDb.load("cinema-video-1");
assert.equal(cinema?.kind, "video");
assert.equal(cinema?.createdAt, 123, "cinema createdAt survives restore");
assert.equal(await textOf(cinema?.blob ?? null), "video");
const book = await readingAssetDb.load("book-asset-1", "identity-1", "book-1");
assert.equal(book?.contentHash, "hash-1");
assert.equal(await textOf(book?.blob ?? null), "book-text");
assert.equal(await textOf(await readingAssetDb.loadCover("book-1")), "book-cover");

// Old backup without media parses and carries no media section.
const legacy = parseSystemBackup({
  format: "fanfanji-system-backup",
  version: 3,
  kind: "full",
  exportedAt: 1,
  localStorage: {},
  indexedDb: {},
});
assert.equal(legacy.media, undefined, "pre-media backups restore without touching media");

// Malformed media is rejected, not silently dropped.
assert.throws(() => parseSystemBackup({
  format: "fanfanji-system-backup",
  version: 3,
  kind: "full",
  exportedAt: 1,
  localStorage: {},
  indexedDb: {},
  media: { version: 1, stores: { "image-assets": [{ id: "x", data: "!!!not-base64" }] } },
}), /媒体数据格式无效/);

console.log("systemBackupMedia.test.ts passed");
