import { SnapshotWriteGuard, expectedRowsSnapshot } from "./saveConflictGuard";
import type { Message, OfflineStory } from "../../types";
import { canWriteMemoryStorage } from "./memoryWriterCoordination";
import { storageKeys } from "./storageKeys";

const OFFLINE_STORY_ENTRY_DB_NAME = "FanfanjiOfflineStoryEntryDB";
const OFFLINE_STORY_ENTRY_DB_VERSION = 1;
const OFFLINE_STORY_METADATA_STORE_NAME = "stories";
const OFFLINE_STORY_MESSAGE_STORE_NAME = "storyMessages";

interface OfflineStoryMetadataRecord extends Omit<OfflineStory, "messages"> {
  position: number;
  messageCount: number;
}

interface OfflineStoryMessageRecord {
  recordId: string;
  storyId: string;
  position: number;
  message: Message;
}

const clone = <T>(value: T): T => typeof structuredClone === "function"
  ? structuredClone(value)
  : JSON.parse(JSON.stringify(value)) as T;

function toMetadata(story: OfflineStory, position: number): OfflineStoryMetadataRecord {
  const { messages, ...metadata } = story;
  return { ...clone(metadata), position, messageCount: messages.length };
}

function toMessageEntries(story: OfflineStory): OfflineStoryMessageRecord[] {
  return story.messages.map((message, position) => ({
    recordId: `${story.id}::${position}`,
    storyId: story.id,
    position,
    message: clone(message),
  }));
}

export class OfflineStoryEntryDB {
  private guard = new SnapshotWriteGuard();
  private db: IDBDatabase | null = null;
  private writeQueue: Promise<void> = Promise.resolve();

  private async init(): Promise<IDBDatabase> {
    if (this.db) return this.db;
    if (typeof indexedDB === "undefined") throw new Error("IndexedDB is unavailable");
    return new Promise((resolve, reject) => {
      const request = indexedDB.open(OFFLINE_STORY_ENTRY_DB_NAME, OFFLINE_STORY_ENTRY_DB_VERSION);
      request.onupgradeneeded = () => {
        const database = request.result;
        if (!database.objectStoreNames.contains(OFFLINE_STORY_METADATA_STORE_NAME)) {
          database.createObjectStore(OFFLINE_STORY_METADATA_STORE_NAME, { keyPath: "id" });
        }
        if (!database.objectStoreNames.contains(OFFLINE_STORY_MESSAGE_STORE_NAME)) {
          const store = database.createObjectStore(OFFLINE_STORY_MESSAGE_STORE_NAME, { keyPath: "recordId" });
          store.createIndex("byStoryId", "storyId", { unique: false });
        }
      };
      request.onsuccess = () => {
        this.db = request.result;
        this.db.onversionchange = () => {
          this.db?.close();
          this.db = null;
        };
        resolve(request.result);
      };
      request.onerror = () => reject(request.error);
      request.onblocked = () => reject(new Error("Offline story entry database is blocked"));
    });
  }

  private enqueue(operation: (database: IDBDatabase) => Promise<void>): Promise<void> {
    const next = this.writeQueue.then(async () => {
      const database = await this.init();
      if (!canWriteMemoryStorage(storageKeys.offlineStories)) throw new Error("线下存储只读，请刷新页面后重试");
      return operation(database);
    });
    this.writeQueue = next.catch(() => undefined);
    return next;
  }

  async loadAll(): Promise<OfflineStory[]> {
    const database = await this.init();
    const records = await new Promise<{ metadata: OfflineStoryMetadataRecord[]; messages: OfflineStoryMessageRecord[] }>((resolve, reject) => {
      const transaction = database.transaction([OFFLINE_STORY_METADATA_STORE_NAME, OFFLINE_STORY_MESSAGE_STORE_NAME], "readonly");
      const metadataRequest = transaction.objectStore(OFFLINE_STORY_METADATA_STORE_NAME).getAll();
      const messagesRequest = transaction.objectStore(OFFLINE_STORY_MESSAGE_STORE_NAME).getAll();
      let metadata: OfflineStoryMetadataRecord[] | null = null;
      let messages: OfflineStoryMessageRecord[] | null = null;
      const finish = () => {
        if (metadata && messages) resolve({ metadata, messages });
      };
      metadataRequest.onsuccess = () => { metadata = Array.isArray(metadataRequest.result) ? metadataRequest.result as OfflineStoryMetadataRecord[] : []; finish(); };
      messagesRequest.onsuccess = () => { messages = Array.isArray(messagesRequest.result) ? messagesRequest.result as OfflineStoryMessageRecord[] : []; finish(); };
      metadataRequest.onerror = () => reject(metadataRequest.error);
      messagesRequest.onerror = () => reject(messagesRequest.error);
      transaction.onerror = () => reject(transaction.error);
    });
    this.guard.capture(OFFLINE_STORY_METADATA_STORE_NAME, records.metadata);
    this.guard.capture(OFFLINE_STORY_MESSAGE_STORE_NAME, records.messages);
    const groupedMessages = new Map<string, OfflineStoryMessageRecord[]>();
    records.messages.forEach((entry) => {
      const existing = groupedMessages.get(entry.storyId) || [];
      existing.push(entry);
      groupedMessages.set(entry.storyId, existing);
    });
    return records.metadata
      .sort((left, right) => left.position - right.position)
      .map((metadata) => {
        const { position: _position, messageCount: _messageCount, ...storyMetadata } = metadata;
        const messages = (groupedMessages.get(metadata.id) || [])
          .sort((left, right) => left.position - right.position)
          .map((entry) => clone(entry.message));
        return { ...clone(storyMetadata), messages } as OfflineStory;
      });
  }

  async replaceAll(stories: readonly OfflineStory[]): Promise<void> {
    await this.enqueue((database) => new Promise<void>((resolve, reject) => {
      const transaction = database.transaction([OFFLINE_STORY_METADATA_STORE_NAME, OFFLINE_STORY_MESSAGE_STORE_NAME], "readwrite");
      this.guard.protect(transaction, [OFFLINE_STORY_METADATA_STORE_NAME, OFFLINE_STORY_MESSAGE_STORE_NAME]);
      const metadataStore = transaction.objectStore(OFFLINE_STORY_METADATA_STORE_NAME);
      const messageStore = transaction.objectStore(OFFLINE_STORY_MESSAGE_STORE_NAME);
      metadataStore.clear();
      messageStore.clear();
      const metadata = stories.map((story, position) => toMetadata(story, position));
      const messageEntries = stories.flatMap((story) => toMessageEntries(story));
      metadata.forEach((record) => metadataStore.put(record));
      messageEntries.forEach((entry) => messageStore.put(entry));
      this.guard.captureAfter(transaction, [OFFLINE_STORY_METADATA_STORE_NAME, OFFLINE_STORY_MESSAGE_STORE_NAME], {
        [OFFLINE_STORY_METADATA_STORE_NAME]: expectedRowsSnapshot(metadata, (record) => record.id),
        [OFFLINE_STORY_MESSAGE_STORE_NAME]: expectedRowsSnapshot(messageEntries, (entry) => entry.recordId),
      });
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error);
    }));
  }

  async save(story: OfflineStory): Promise<void> {
    await this.enqueue((database) => new Promise<void>((resolve, reject) => {
      const transaction = database.transaction([OFFLINE_STORY_METADATA_STORE_NAME, OFFLINE_STORY_MESSAGE_STORE_NAME], "readwrite");
      this.guard.protect(transaction, [OFFLINE_STORY_METADATA_STORE_NAME, OFFLINE_STORY_MESSAGE_STORE_NAME]);
      const metadataStore = transaction.objectStore(OFFLINE_STORY_METADATA_STORE_NAME);
      const messageStore = transaction.objectStore(OFFLINE_STORY_MESSAGE_STORE_NAME);
      const existingKeysRequest = messageStore.index("byStoryId").getAllKeys(story.id);
      const existingMetadataRequest = metadataStore.get(story.id);
      let existingKeys: IDBValidKey[] | null = null;
      let existingPosition = 0;
      let readyRequests = 0;
      const commit = () => {
        if (existingKeys === null || readyRequests < 2) return;
        existingKeys.forEach((key) => messageStore.delete(key));
        metadataStore.put(toMetadata(story, existingPosition));
        toMessageEntries(story).forEach((entry) => messageStore.put(entry));
        this.guard.captureAfter(transaction, [OFFLINE_STORY_METADATA_STORE_NAME, OFFLINE_STORY_MESSAGE_STORE_NAME]);
      };
      existingKeysRequest.onsuccess = () => {
        existingKeys = existingKeysRequest.result;
        readyRequests += 1;
        commit();
      };
      existingMetadataRequest.onsuccess = () => {
        const metadata = existingMetadataRequest.result as OfflineStoryMetadataRecord | undefined;
        existingPosition = metadata && Number.isFinite(metadata.position) ? metadata.position : 0;
        readyRequests += 1;
        commit();
      };
      existingKeysRequest.onerror = () => transaction.abort();
      existingMetadataRequest.onerror = () => transaction.abort();
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error || new Error("Offline story entry write aborted"));
    }));
  }

  async delete(storyId: string): Promise<void> {
    await this.enqueue((database) => new Promise<void>((resolve, reject) => {
      const transaction = database.transaction([OFFLINE_STORY_METADATA_STORE_NAME, OFFLINE_STORY_MESSAGE_STORE_NAME], "readwrite");
      this.guard.protect(transaction, [OFFLINE_STORY_METADATA_STORE_NAME, OFFLINE_STORY_MESSAGE_STORE_NAME]);
      const messageStore = transaction.objectStore(OFFLINE_STORY_MESSAGE_STORE_NAME);
      const keysRequest = messageStore.index("byStoryId").getAllKeys(storyId);
      keysRequest.onsuccess = () => {
        keysRequest.result.forEach((key) => messageStore.delete(key));
        transaction.objectStore(OFFLINE_STORY_METADATA_STORE_NAME).delete(storyId);
        this.guard.captureAfter(transaction, [OFFLINE_STORY_METADATA_STORE_NAME, OFFLINE_STORY_MESSAGE_STORE_NAME]);
      };
      keysRequest.onerror = () => transaction.abort();
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error || new Error("Offline story entry delete aborted"));
    }));
  }

  async clearAll(): Promise<void> {
    await this.enqueue((database) => new Promise<void>((resolve, reject) => {
      const transaction = database.transaction([OFFLINE_STORY_METADATA_STORE_NAME, OFFLINE_STORY_MESSAGE_STORE_NAME], "readwrite");
      this.guard.protect(transaction, [OFFLINE_STORY_METADATA_STORE_NAME, OFFLINE_STORY_MESSAGE_STORE_NAME]);
      transaction.objectStore(OFFLINE_STORY_METADATA_STORE_NAME).clear();
      transaction.objectStore(OFFLINE_STORY_MESSAGE_STORE_NAME).clear();
      this.guard.captureAfter(transaction, [OFFLINE_STORY_METADATA_STORE_NAME, OFFLINE_STORY_MESSAGE_STORE_NAME], {
        [OFFLINE_STORY_METADATA_STORE_NAME]: "[]",
        [OFFLINE_STORY_MESSAGE_STORE_NAME]: "[]",
      });
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error);
    }));
  }
}

export const offlineStoryEntryDb = new OfflineStoryEntryDB();
