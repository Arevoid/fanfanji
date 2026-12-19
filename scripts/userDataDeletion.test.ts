import assert from "node:assert/strict";
import { indexedDB } from "fake-indexeddb";
import { deleteSelectedUserAppData, getUserDataAppUsage } from "../src/features/settings/userDataDeletion";
import { readingAssetDb } from "../src/core/storage/readingAssetDb";
import { audioDb } from "../src/core/storage/audioDb";

class MemoryStorage implements Storage {
  private readonly values = new Map<string, string>();
  get length(): number { return this.values.size; }
  clear(): void { this.values.clear(); }
  getItem(key: string): string | null { return this.values.get(key) ?? null; }
  key(index: number): string | null { return [...this.values.keys()][index] ?? null; }
  removeItem(key: string): void { this.values.delete(key); }
  setItem(key: string, value: string): void { this.values.set(key, value); }
}

const storage = new MemoryStorage();
storage.setItem("phone_memo_notes", JSON.stringify([{ id: "note-1" }]));
storage.setItem("phone_memo_todos", JSON.stringify([{ id: "todo-1" }]));
storage.setItem("phone_messages_v3", JSON.stringify([{ id: "message-1" }]));
storage.setItem("phone_forum_threads", JSON.stringify([{ id: "thread-1" }]));
(globalThis as unknown as { window: { localStorage: Storage } }).window = { localStorage: storage };
Object.assign(globalThis, { indexedDB });

const before = getUserDataAppUsage();
assert.ok((before.find((entry) => entry.appId === "notes")?.bytes || 0) > 0);

const result = await deleteSelectedUserAppData(["notes"]);
assert.deepEqual(result.apps, ["notes"]);
assert.equal(storage.getItem("phone_memo_notes"), null);
assert.equal(storage.getItem("phone_memo_todos"), null);
assert.notEqual(storage.getItem("phone_messages_v3"), null, "unselected chat data must remain");
assert.notEqual(storage.getItem("phone_forum_threads"), null, "unselected forum data must remain");

await deleteSelectedUserAppData(["forum"]);
assert.equal(storage.getItem("phone_forum_threads"), null);
assert.notEqual(storage.getItem("phone_messages_v3"), null);

// Reading deletion must not wipe the shared metadata store: characters,
// messages, moments, settings overlays and the semantic index live there too.
await readingAssetDb.saveMetadataValue("reading-store", { books: [{ id: "book-1" }] });
await readingAssetDb.saveMetadataValue("reading-co-reading-store", { rooms: [] });
await readingAssetDb.saveMetadataValue("reading-co-story-store", { stories: [] });
await readingAssetDb.saveMetadataValue("character-archive-v4", [{ id: "character-1" }]);
await readingAssetDb.saveMetadataValue("messages-v4", [{ id: "message-1" }]);
await readingAssetDb.saveMetadataValue("moments-v4", [{ id: "moment-1" }]);
await readingAssetDb.saveMetadataValue("user-settings-durable-overlay-v1", { version: 1, name: "keep" });
await readingAssetDb.saveMetadataValue("memory-semantic-index.v1:[]", { entries: [] });
await deleteSelectedUserAppData(["reading"]);
assert.equal(await readingAssetDb.loadMetadataValue("reading-store"), null);
assert.equal(await readingAssetDb.loadMetadataValue("reading-co-reading-store"), null);
assert.equal(await readingAssetDb.loadMetadataValue("reading-co-story-store"), null);
assert.deepEqual(await readingAssetDb.loadMetadataValue("character-archive-v4"), [{ id: "character-1" }], "deleting reading must not delete characters");
assert.deepEqual(await readingAssetDb.loadMetadataValue("messages-v4"), [{ id: "message-1" }], "deleting reading must not delete chat");
assert.deepEqual(await readingAssetDb.loadMetadataValue("moments-v4"), [{ id: "moment-1" }], "deleting reading must not delete moments");
assert.deepEqual(await readingAssetDb.loadMetadataValue("user-settings-durable-overlay-v1"), { version: 1, name: "keep" });
assert.deepEqual(await readingAssetDb.loadMetadataValue("memory-semantic-index.v1:[]"), { entries: [] });

// Music deletion must not wipe chat voice/TTS cache entries sharing the
// track-file store; only library-recorded track files, orphaned local
// uploads and covers go.
storage.setItem("phone_music_tracks", JSON.stringify([
  { id: "local-track-100", audioAssetId: "local-track-100", coverAssetId: "track-cover-local-track-100" },
  { id: "remote-1", audioAssetId: "imported-audio-1" },
]));
await audioDb.saveTrackFile("local-track-100", new Blob(["song"]));
await audioDb.saveTrackFile("imported-audio-1", new Blob(["imported"]));
await audioDb.saveTrackFile("local-track-999-orphan", new Blob(["orphan"]));
await audioDb.saveTrackFile("tts_v4:minimax:default:model:voice:1:0:1:你好", new Blob(["voice"]));
await audioDb.saveTrackCover("track-cover-local-track-100", new Blob(["cover"]));
await deleteSelectedUserAppData(["music"]);
assert.equal(storage.getItem("phone_music_tracks"), null);
assert.equal(await audioDb.getTrackFile("local-track-100"), null);
assert.equal(await audioDb.getTrackFile("imported-audio-1"), null, "library-recorded track files are deleted even without the local-track- prefix");
assert.equal(await audioDb.getTrackFile("local-track-999-orphan"), null);
assert.notEqual(await audioDb.getTrackFile("tts_v4:minimax:default:model:voice:1:0:1:你好"), null, "deleting music must not delete chat voice cache");
assert.equal(await audioDb.getTrackCover("track-cover-local-track-100"), null);

// Chat deletion removes its own shared-store record and leaves the rest.
await deleteSelectedUserAppData(["chat"]);
assert.equal(await readingAssetDb.loadMetadataValue("messages-v4"), null);
assert.deepEqual(await readingAssetDb.loadMetadataValue("character-archive-v4"), [{ id: "character-1" }]);
assert.deepEqual(await readingAssetDb.loadMetadataValue("moments-v4"), [{ id: "moment-1" }]);

console.log("user data deletion tests passed");
