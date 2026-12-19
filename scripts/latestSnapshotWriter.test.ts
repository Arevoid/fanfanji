import assert from "node:assert/strict";
import { createLatestSnapshotWriter } from "../src/core/storage/latestSnapshotWriter";

const persisted: number[] = [];
let releaseFirstWrite: (() => void) | null = null;
let rejectNextWrite = false;

const writer = createLatestSnapshotWriter(
  (value: number) => value,
  async (value) => {
    persisted.push(value);
    if (value === 1) {
      await new Promise<void>((resolve) => { releaseFirstWrite = resolve; });
    }
    if (rejectNextWrite) {
      rejectNextWrite = false;
      throw new Error("expected persistence failure");
    }
  },
);

const firstWrite = writer.enqueue(1);
const secondWrite = writer.enqueue(2);
const thirdWrite = writer.enqueue(3);
assert.equal(persisted.join(","), "1", "the first write starts immediately");
releaseFirstWrite?.();
await Promise.all([firstWrite, secondWrite, thirdWrite]);
assert.deepEqual(persisted, [1, 3], "intermediate snapshots are coalesced");

rejectNextWrite = true;
await assert.rejects(writer.enqueue(4), /expected persistence failure/);
await writer.enqueue(5);
assert.deepEqual(persisted, [1, 3, 4, 5], "a failed write does not poison the writer");

let releaseFlush: (() => void) | null = null;
let flushPersisted = false;
const flushWriter = createLatestSnapshotWriter(
  (value: number) => value,
  async (value) => {
    flushPersisted = value === 10;
    await new Promise<void>((resolve) => { releaseFlush = resolve; });
  },
);
flushWriter.enqueue(10);
let flushCompleted = false;
const flushPromise = flushWriter.flush().then(() => { flushCompleted = true; });
await Promise.resolve();
assert.equal(flushPersisted, true, "flush observes the active persistence transaction");
assert.equal(flushCompleted, false, "flush does not resolve before the write completes");
releaseFlush?.();
await flushPromise;
assert.equal(flushCompleted, true, "flush resolves after the writer becomes idle");

let releaseFailingWrite: (() => void) | null = null;
const recoveredSnapshots: number[] = [];
const recoveringWriter = createLatestSnapshotWriter(
  (value: number) => value,
  async (value) => {
    recoveredSnapshots.push(value);
    if (value === 30) {
      await new Promise<void>((resolve) => { releaseFailingWrite = resolve; });
      throw new Error("old snapshot failed");
    }
  },
);
const recoveringWrite = recoveringWriter.enqueue(30);
void recoveringWrite.catch(() => undefined);
void recoveringWriter.enqueue(31).catch(() => undefined);
releaseFailingWrite?.();
await recoveringWrite;
assert.deepEqual(recoveredSnapshots, [30, 31], "a failed in-flight snapshot must not discard a newer queued snapshot");
await recoveringWriter.flush();

const failedFlushWriter = createLatestSnapshotWriter(
  (value: number) => value,
  async () => { throw new Error("flush persistence failure"); },
);
void failedFlushWriter.enqueue(20).catch(() => undefined);
await assert.rejects(failedFlushWriter.flush(), /flush persistence failure/, "flush reports a completed write failure");

// A failed snapshot is retained and reported, then retried by flush().
const failureEvents: Array<{ key?: string; error?: string; source?: string }> = [];
Object.assign(globalThis, {
  window: {
    dispatchEvent: (event: Event) => {
      failureEvents.push((event as CustomEvent).detail);
      return true;
    },
    addEventListener: () => undefined,
  },
});
let failNextPersist = true;
const retainedAttempts: number[] = [];
const retainedWriter = createLatestSnapshotWriter(
  (value: number) => value,
  async (value) => {
    retainedAttempts.push(value);
    if (failNextPersist) {
      failNextPersist = false;
      const error = new Error("quota") as Error & { name: string };
      error.name = "QuotaExceededError";
      throw error;
    }
  },
  { key: "messages-v4", source: "indexeddb" },
);
await assert.rejects(retainedWriter.enqueue(40), /quota/);
assert.deepEqual(
  failureEvents,
  [{ key: "messages-v4", error: "quota", source: "indexeddb" }],
  "a failed snapshot is reported through the storage-write banner event",
);
await retainedWriter.flush();
assert.deepEqual(retainedAttempts, [40, 40], "flush retries the retained failed snapshot");
await retainedWriter.flush();
assert.deepEqual(retainedAttempts, [40, 40], "a recovered snapshot is not rewritten by later flushes");

// A deliberately rolled-back snapshot can be discarded instead of retried.
let discardAttempts = 0;
const discardWriter = createLatestSnapshotWriter(
  (value: number) => value,
  async () => { discardAttempts += 1; throw new Error("always fails"); },
  { key: "reading-store", source: "indexeddb" },
);
await assert.rejects(discardWriter.enqueue(50), /always fails/);
discardWriter.discardRetainedSnapshot();
await discardWriter.flush();
assert.equal(discardAttempts, 1, "discarded retained snapshots are not retried");

console.log("latest snapshot writer tests passed");
