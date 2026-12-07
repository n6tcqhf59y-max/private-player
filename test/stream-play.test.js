import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

import {
  GCM_TAG_BYTES,
  IV_BYTES,
  PVID_HEADER_SIZE,
  decryptChunked,
  decryptPvidRange,
  encryptChunked,
  generateDEKBytes,
  importDEK,
} from "../js/crypto.js";
import {
  PLAY_RANGE_MAX,
  PLAY_CONCURRENCY_MAX,
  chunksForPlainRange,
  playbackByteWindow,
  pvidChunkLayout,
} from "../js/stream-play.js";

const root = new URL("..", import.meta.url);

function readRoot(path) {
  return readFileSync(new URL(path, root), "utf8");
}

function trackingBlob(bytes) {
  const reads = [];
  return {
    reads,
    size: bytes.length,
    slice(start, end = bytes.length) {
      reads.push([start, end]);
      const copy = bytes.slice(start, end);
      return { arrayBuffer: async () => copy.buffer };
    },
  };
}

describe("长视频按段解密", () => {
  it("只读取覆盖该区间的分块，明文与整段解密一致", async () => {
    const plain = new Uint8Array(160);
    for (let i = 0; i < plain.length; i += 1) plain[i] = (i * 7 + 3) % 251;
    const dek = await importDEK(await generateDEKBytes());
    const chunkSize = 32;
    const pvid = await encryptChunked(dek, plain, chunkSize);
    assert.deepEqual(await decryptChunked(dek, pvid), plain);

    const tracked = trackingBlob(pvid);
    const mid = await decryptPvidRange(dek, tracked, 140, 150);
    assert.deepEqual(mid.bytes, plain.subarray(140, 150));
    assert.deepEqual(chunksForPlainRange(plain.length, chunkSize, 140, 150), [4]);
    const chunkReads = tracked.reads.filter(([start]) => start !== 0);
    assert.equal(chunkReads.length, 1);
    const layout = pvidChunkLayout(plain.length, chunkSize, 4);
    assert.deepEqual(chunkReads[0], [layout.encOffset, layout.encOffset + layout.encLength]);
    assert.ok(chunkReads[0][1] - chunkReads[0][0] < pvid.length - PVID_HEADER_SIZE);
    assert.equal(layout.encOffset, PVID_HEADER_SIZE + 4 * (IV_BYTES + chunkSize + GCM_TAG_BYTES));

    const across = trackingBlob(pvid);
    const span = await decryptPvidRange(dek, across, 50, 120);
    assert.deepEqual(span.bytes, plain.subarray(50, 120));
    assert.deepEqual(chunksForPlainRange(plain.length, chunkSize, 50, 120), [1, 2, 3]);
    // 连续窗口一次读取后再按块解密，不再每块单独 slice。
    assert.equal(across.reads.filter(([start]) => start !== 0).length, 1);
    assert.deepEqual(chunksForPlainRange(1_000_000_000, 1024 * 1024, 50_000_000, 50_000_100), [
      Math.floor(50_000_000 / (1024 * 1024)),
    ]);
  });

  it("到文件尾的范围请求也不会一次取出整段", () => {
    assert.equal(PLAY_RANGE_MAX, 8 * 1024 * 1024);
    const open = playbackByteWindow(1_000_000_000, "bytes=0-");
    assert.equal(open.start, 0);
    assert.equal(open.end, PLAY_RANGE_MAX - 1);
    assert.equal(open.end - open.start + 1, PLAY_RANGE_MAX);
    const probe = playbackByteWindow(5000, "bytes=0-1");
    assert.equal(probe.start, 0);
    assert.equal(probe.end, 1);
    const tail = playbackByteWindow(1000, "bytes=900-");
    assert.equal(tail.start, 900);
    assert.equal(tail.end, 999);
    const suffix = playbackByteWindow(1000, "bytes=-20");
    assert.equal(suffix.start, 980);
    assert.equal(suffix.end, 999);
    assert.equal(playbackByteWindow(100, "bytes=100-120").unsatisfiable, true);
  });

  it("播放走分段地址，服务线程不缓存明文", () => {
    assert.equal(PLAY_CONCURRENCY_MAX, 3);
    const app = readRoot("js/app.js");
    const sw = readRoot("sw.js");
    const html = readRoot("index.html");
    const play = app.slice(app.indexOf("async function loadCurrentVideo"), app.indexOf("function playMediaUrl"));
    assert.match(play, /ensurePlayController/);
    assert.match(play, /playSession/);
    assert.match(play, /playMediaUrl/);
    assert.match(app, /play-media\/\$\{encodeURIComponent\(id\)\}/);
    assert.ok(play.indexOf("ensurePlayController") < play.indexOf("decryptPvidBlob"));
    assert.match(app, /decryptPvidRange/);
    assert.match(app, /PLAY_CONCURRENCY_MAX/);
    assert.match(app, /acquirePlayRangeSlot/);
    assert.match(app, /releasePlayRangeSlot/);
    assert.match(app, /gitbb-play-range/);
    assert.match(app, /clearIdleTimer/);
    assert.match(html, /media-src 'self' blob:/);
    assert.match(sw, /\/play-media\//);
    assert.match(sw, /gitbb-play-range/);
    assert.match(sw, /no-store/);
    assert.match(sw, /const PLAY_RANGE_MAX = 8 \* 1024 \* 1024/);
    const handler = sw.slice(sw.indexOf("async function handlePlayRequest"), sw.indexOf('self.addEventListener("fetch"'));
    assert.equal(handler.includes("cache.put"), false);
    assert.match(readRoot("js/export.js"), /导出完毕/);
    assert.match(readRoot("js/lock-policy.js"), /playbackInProgress/);
  });
});
