import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

import { formatBytes } from "../js/util.js";
import {
  CLEANUP_DONE_TITLE,
  CLEANUP_PROGRESS_TITLE,
  cleanupDoneText,
  cleanupRatio,
  cleanupStatusText,
  opfsReleaseAllowed,
  selectOrphanMedia,
  selectRedundantIdbKeys,
  selectTempPlaintext,
} from "../js/storage-cleanup.js";

const root = new URL("..", import.meta.url);

describe("进应用时清掉明文暂存", () => {
  it("只选 exports 和 export-plain，不选加密视频", () => {
    const items = selectTempPlaintext({
      opfsFiles: [
        { parts: ["videos"], name: "a.pvid", bytes: 100 },
        { parts: ["thumbs"], name: "a.pth", bytes: 10 },
        { parts: ["exports", "t1"], name: "movie.mp4", bytes: 50 },
        { parts: ["exports"], name: "partial.bin", bytes: 5 },
      ],
      idbBlobs: [
        { key: "video:abc", bytes: 9 },
        { key: "export-plain:t1", bytes: 7 },
        { key: "vault", bytes: 1 },
      ],
    });
    assert.deepEqual(
      items.map((item) => (item.kind === "idb" ? item.key : [...item.parts, item.name].join("/"))),
      ["exports/t1/movie.mp4", "exports/partial.bin", "export-plain:t1"]
    );
  });

  it("进度按已经删掉的字节走", () => {
    assert.equal(cleanupRatio({ doneBytes: 0, totalBytes: 4, doneCount: 0, totalCount: 2 }), 0);
    assert.equal(cleanupRatio({ doneBytes: 1, totalBytes: 4, doneCount: 0, totalCount: 2 }), 0.25);
    assert.equal(cleanupRatio({ doneBytes: 0, totalBytes: 0, doneCount: 1, totalCount: 4 }), 0.25);
    const text = cleanupStatusText({
      doneBytes: 0,
      totalBytes: 2 * 1024 * 1024 * 1024,
      doneCount: 0,
      totalCount: 1,
      format: formatBytes,
    });
    assert.equal(
      text,
      "已删除 0 B / 2.00 GB。Safari 要等这些明文文件真正删掉，网站数据的数字才会下降。加密视频不会动。"
    );
    assert.equal(CLEANUP_PROGRESS_TITLE, "清掉明文暂存");
  });

  it("删完后说明网站数据要等文件真正删除才会下降", () => {
    const gb = 1024 * 1024 * 1024;
    assert.equal(
      cleanupDoneText({
        freedBytes: 2 * gb,
        failedCount: 0,
        usageBefore: 8 * gb,
        usageAfter: 6 * gb,
        format: formatBytes,
      }),
      "已经删掉 2.00 GB。本站占用从 8.00 GB 降到 6.00 GB。Safari 的网站数据要等这些明文文件真正删掉才会下降。加密视频还在库里。"
    );
    assert.equal(CLEANUP_DONE_TITLE, "明文已经删掉");
    assert.match(
      cleanupDoneText({ freedBytes: 0, failedCount: 1, format: formatBytes }),
      /还有 1 个没删掉/
    );
  });

  it("先把文件截成空再删除，启动时用这个进度，不删加密视频", () => {
    const storage = readFileSync(new URL("js/storage.js", root), "utf8");
    const release = storage.slice(
      storage.indexOf("async function releaseOpfsFile"),
      storage.indexOf("export async function releaseTempPlaintext")
    );
    assert.equal(release.includes("createWritable"), false);
    assert.match(release, /removeEntry/);
    const sweep = storage.slice(
      storage.indexOf("export async function sweepLegacyExports"),
      storage.indexOf("export async function loadDiag")
    );
    assert.equal(sweep.includes("removeEntry"), false);
    assert.equal(/deleteEncryptedVideo/.test(sweep), false);
    const worker = readFileSync(new URL("js/opfs-release-worker.js", root), "utf8");
    assert.match(worker, /truncate\(0\)/);
    assert.ok(worker.indexOf("truncate(0)") < worker.lastIndexOf("removeEntry"));
    assert.match(worker, /exports/);
    assert.match(worker, /opfsReleaseAllowed/);
    assert.match(worker, /owned/);
    const app = readFileSync(new URL("js/app.js", root), "utf8");
    const ui = app.slice(app.indexOf("async function maybeCleanupTempPlaintext"), app.indexOf("async function boot"));
    assert.match(ui, /cleanupStatusText/);
    assert.match(ui, /showProgress/);
    assert.match(ui, /releaseTempPlaintext/);
    assert.equal(/deleteEncryptedVideo/.test(ui), false);
    const boot = app.slice(app.indexOf("async function boot"));
    assert.equal(boot.includes("showStorageReport"), false);
    assert.equal(/sweepLegacyExports|maybeCleanupTempPlaintext|releaseTempPlaintext/.test(boot), false);
  });

  it("删掉的加密视频和缩略图可以先截成 0，临时清理仍然碰不到它们", () => {
    assert.equal(opfsReleaseAllowed(["videos"], "abc.pvid", "owned"), true);
    assert.equal(opfsReleaseAllowed(["thumbs"], "abc.pth", "owned"), true);
    assert.equal(opfsReleaseAllowed(["exports", "t1"], "movie.mp4", "temp"), true);
    assert.equal(opfsReleaseAllowed(["exports"], "t1.bin", "temp"), true);
    assert.equal(opfsReleaseAllowed(["videos"], "abc.pvid", "temp"), false);
    assert.equal(opfsReleaseAllowed(["thumbs"], "abc.pth", "temp"), false);
    assert.equal(opfsReleaseAllowed(["exports", "videos"], "a.pvid", "owned"), false);
    assert.equal(opfsReleaseAllowed(["videos"], "../x.pvid", "owned"), false);
    assert.equal(opfsReleaseAllowed(["videos"], "abc.txt", "owned"), false);
    assert.equal(opfsReleaseAllowed(["videos", "nested"], "abc.pvid", "owned"), false);
  });

  it("只有不在目录里的加密文件和缩略图算残留", () => {
    const items = selectOrphanMedia(
      [
        { parts: ["videos"], name: "keep.pvid" },
        { parts: ["videos"], name: "gone.pvid" },
        { parts: ["thumbs"], name: "keep.pth" },
        { parts: ["thumbs"], name: "gone.pth" },
        { parts: ["exports"], name: "x.bin" },
        { parts: ["videos", "nested"], name: "gone.pvid" },
      ],
      ["keep"]
    );
    assert.deepEqual(
      items.map((item) => `${item.kind}:${item.id}`),
      ["video:gone", "thumb:gone"]
    );
  });

  it("OPFS 里已经有的视频，只丢掉 IndexedDB 里的同一份", () => {
    assert.deepEqual(
      selectRedundantIdbKeys(
        ["video:a", "video:b", "thumb:a", "thumb:c", "export-plain:t", "vault"],
        { videos: ["a"], thumbs: ["a"] }
      ),
      ["video:a", "thumb:a"]
    );
    assert.deepEqual(selectRedundantIdbKeys(["video:a"], { videos: [], thumbs: [] }), []);
  });

  it("删除加密视频、缩略图和导出暂存都先截成 0 再删", () => {
    const storage = readFileSync(new URL("js/storage.js", root), "utf8");
    const release = storage.slice(
      storage.indexOf("async function releaseOpfsFile"),
      storage.indexOf("async function emptyThenRemoveOpfsFile")
    );
    assert.equal(release.includes("createWritable"), false);
    assert.match(release, /askReleaseWorker/);
    assert.match(release, /removeEntry/);
    assert.match(release, /opfsReleaseAllowed/);
    const writer = readFileSync(new URL("js/opfs-write-worker.js", root), "utf8");
    assert.match(writer, /createSyncAccessHandle/);
    assert.match(writer, /truncate\(0\)/);
    assert.equal(/createWritable\(/.test(writer), false);
    assert.equal(storage.includes("createWritable"), false);
    const video = storage.slice(
      storage.indexOf("export async function deleteEncryptedVideo"),
      storage.indexOf("export async function writeEncryptedThumb")
    );
    const thumb = storage.slice(
      storage.indexOf("export async function deleteEncryptedThumb"),
      storage.indexOf("function exportPlainKey")
    );
    const plain = storage.slice(
      storage.indexOf("export async function deleteExportPlain"),
      storage.indexOf("export async function requestPersist")
    );
    assert.match(video, /releaseOpfsFile/);
    assert.match(thumb, /releaseOpfsFile/);
    assert.match(plain, /releaseOpfsFile/);
    assert.match(plain, /walkExports/);
  });

  it("解锁后清残留和旧缓存，不删目录里的加密视频", () => {
    const app = readFileSync(new URL("js/app.js", root), "utf8");
    const after = app.slice(app.indexOf("async function afterUnlock"), app.indexOf("async function unlockWithPassword"));
    assert.match(after, /reclaimUnusedStorage/);
    const reclaim = app.slice(app.indexOf("async function reclaimUnusedStorage"), app.indexOf("async function boot"));
    assert.match(reclaim, /sweepLegacyExports/);
    assert.match(reclaim, /releaseOrphanMedia/);
    assert.match(reclaim, /dropRedundantIdbBlobs/);
    assert.match(reclaim, /maybeCleanupTempPlaintext/);
    assert.equal(/deleteEncryptedVideo/.test(reclaim), false);
    const sw = readFileSync(new URL("sw.js", root), "utf8");
    const activate = sw.slice(sw.indexOf('self.addEventListener("activate"'), sw.indexOf("const PLAY_RANGE_MAX"));
    assert.match(activate, /caches\.delete/);
    assert.match(activate, /gitbb-v\\d\+/);
    assert.equal(/removeEntry/.test(activate), false);
  });
});
