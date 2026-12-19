import assert from "node:assert/strict";
import { indexedDB } from "fake-indexeddb";
import { imageAssetDb } from "../src/core/storage/imageAssetDb";
import {
  getOrCreateThumbnail,
  isThumbnailAssetId,
  thumbnailAssetId,
  thumbnailSourceAssetId,
} from "../src/core/storage/imageThumbnail";

Object.assign(globalThis, { indexedDB });

assert.equal(thumbnailAssetId("asset-1"), "thumb:v1:320:asset-1");
assert.ok(isThumbnailAssetId("thumb:v1:320:asset-1"));
assert.ok(!isThumbnailAssetId("asset-1"));
assert.equal(thumbnailSourceAssetId("thumb:v1:320:asset-1"), "asset-1");
assert.equal(thumbnailSourceAssetId("asset-1"), null);

// Large original: thumbnail generated once, cached, creator not re-run.
const large = new Blob(["x".repeat(200_000)], { type: "image/jpeg" });
await imageAssetDb.saveImage("gallery-1", large);
let creations = 0;
const creator = async () => {
  creations += 1;
  return new Blob(["small-thumb"], { type: "image/webp" });
};
const first = await getOrCreateThumbnail("gallery-1", creator);
assert.equal(await first?.text(), "small-thumb");
assert.equal(await (await imageAssetDb.getImage(thumbnailAssetId("gallery-1")))?.text(), "small-thumb", "thumbnail cached in image store");
const second = await getOrCreateThumbnail("gallery-1", creator);
assert.equal(await second?.text(), "small-thumb");
assert.equal(creations, 1, "cached thumbnail is reused without regeneration");

// Small original: no thumbnail, caller renders the original.
await imageAssetDb.saveImage("gallery-small", new Blob(["tiny"], { type: "image/png" }));
assert.equal(await getOrCreateThumbnail("gallery-small", creator), null);
assert.equal(await imageAssetDb.getImage(thumbnailAssetId("gallery-small")), null);

// Generation failure falls back (null) and keeps the original.
await imageAssetDb.saveImage("gallery-broken", large);
assert.equal(await getOrCreateThumbnail("gallery-broken", async () => null), null);
assert.ok(await imageAssetDb.getImage("gallery-broken"), "original retained after thumbnail failure");

// Overwriting an original invalidates its thumbnail (no stale image).
await imageAssetDb.saveImage("gallery-1", new Blob(["y".repeat(200_000)], { type: "image/jpeg" }));
assert.equal(await imageAssetDb.getImage(thumbnailAssetId("gallery-1")), null, "overwrite clears derived thumbnail");

// Deleting an original deletes its thumbnail too (privacy).
await getOrCreateThumbnail("gallery-1", creator);
assert.ok(await imageAssetDb.getImage(thumbnailAssetId("gallery-1")));
await imageAssetDb.deleteImage("gallery-1");
assert.equal(await imageAssetDb.getImage("gallery-1"), null);
assert.equal(await imageAssetDb.getImage(thumbnailAssetId("gallery-1")), null, "delete clears derived thumbnail");

console.log("imageThumbnail.test.ts passed");
