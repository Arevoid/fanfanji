import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const appMusic = readFileSync(new URL("../src/components/AppMusic.tsx", import.meta.url), "utf8");
const library = readFileSync(new URL("../src/components/music/MusicLibraryPanel.tsx", import.meta.url), "utf8");

assert.match(appMusic, /MusicLibraryPanel/);
assert.match(appMusic, /showLibrary/);
assert.match(appMusic, /queueTracks/);
assert.match(appMusic, /getNeteaseLyrics/);
assert.match(appMusic, /查看歌词/);
assert.match(library, /首页/);
assert.match(library, /本地/);
assert.match(library, /网易云/);
assert.match(library, /搜索/);
assert.match(library, /createNeteaseQrSession/);
assert.match(library, /getNeteasePlaylists/);
assert.match(library, /isNeteaseAuthenticationError/);
assert.match(library, /authState/);
assert.match(library, /正在检查网易云登录状态/);
assert.match(library, /直接扫码连接/);
assert.match(library, /重试读取歌单/);
assert.doesNotMatch(library, /Promise\.all\(\[getNeteaseAccount\(\), getNeteasePlaylists\(\)\]\)/);
assert.match(library, /onOpenImport/);
assert.match(library, /IndexedDB/);
assert.doesNotMatch(library, /localStorage/);

assert.match(library, /consecutiveFailures >= 5/, "QR polling stops after repeated failures");
assert.match(library, /5 \* 60_000/, "QR polling is time-bounded");

console.log("musicLibraryUi tests passed");
