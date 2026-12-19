import assert from "node:assert/strict";

const windowListeners = new Map<string, Array<() => void>>();
const documentListeners = new Map<string, Array<() => void>>();
const dispatched: Array<{ type: string; detail?: unknown }> = [];
const fakeDocument = {
  visibilityState: "visible",
  addEventListener: (type: string, listener: () => void) => {
    documentListeners.set(type, [...(documentListeners.get(type) || []), listener]);
  },
};
Object.assign(globalThis, {
  window: {
    dispatchEvent: (event: Event) => {
      dispatched.push({ type: event.type, detail: (event as CustomEvent).detail });
      return true;
    },
    addEventListener: (type: string, listener: () => void) => {
      windowListeners.set(type, [...(windowListeners.get(type) || []), listener]);
    },
  },
  document: fakeDocument,
});

const {
  STORAGE_WRITE_FAILURE_EVENT,
  notifyStorageWriteFailure,
  registerPendingStorageFlush,
  flushPendingStorageWrites,
  storageWriteErrorKind,
} = await import("../src/core/storage/storageDurability");

notifyStorageWriteFailure("messages-v4", "quota", "indexeddb");
assert.deepEqual(dispatched, [{
  type: STORAGE_WRITE_FAILURE_EVENT,
  detail: { key: "messages-v4", error: "quota", source: "indexeddb" },
}]);

const quotaError = new Error("full") as Error & { name: string };
quotaError.name = "QuotaExceededError";
assert.equal(storageWriteErrorKind(quotaError), "quota");
assert.equal(storageWriteErrorKind(new Error("IndexedDB unavailable")), "unavailable");
assert.equal(storageWriteErrorKind(new Error("boom")), "write");

let flushCount = 0;
const flush = async () => { flushCount += 1; };
registerPendingStorageFlush(flush);
registerPendingStorageFlush(flush);
registerPendingStorageFlush(async () => { throw new Error("one store failing must not block others"); });

await flushPendingStorageWrites();
assert.equal(flushCount, 1, "duplicate registration flushes once and failures are isolated");

assert.equal(windowListeners.get("pagehide")?.length, 1, "pagehide listener installed once");
assert.equal(documentListeners.get("visibilitychange")?.length, 1, "visibility listener installed once");

fakeDocument.visibilityState = "visible";
documentListeners.get("visibilitychange")?.forEach((listener) => listener());
await Promise.resolve();
assert.equal(flushCount, 1, "becoming visible does not flush");

fakeDocument.visibilityState = "hidden";
documentListeners.get("visibilitychange")?.forEach((listener) => listener());
await new Promise((resolve) => setTimeout(resolve, 0));
assert.equal(flushCount, 2, "hiding the page flushes pending writes");

windowListeners.get("pagehide")?.forEach((listener) => listener());
await new Promise((resolve) => setTimeout(resolve, 0));
assert.equal(flushCount, 3, "pagehide flushes pending writes");

console.log("storage durability tests passed");
