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
      storage.indexOf("async function emptyThenRemoveOpfsFile"),
      storage.indexOf("export async function releaseTempPlaintext")
    );
    assert.match(release, /truncate\(0\)/);
    assert.ok(release.indexOf("truncate(0)") < release.indexOf("removeEntry"));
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
    const app = readFileSync(new URL("js/app.js", root), "utf8");
    const ui = app.slice(app.indexOf("async function maybeCleanupTempPlaintext"), app.indexOf("async function boot"));
    assert.match(ui, /cleanupStatusText/);
    assert.match(ui, /showProgress/);
    assert.match(ui, /releaseTempPlaintext/);
    assert.equal(/deleteEncryptedVideo/.test(ui), false);
    const boot = app.slice(app.indexOf("async function boot"));
    assert.match(boot, /showStorageReport/);
    assert.equal(/sweepLegacyExports|maybeCleanupTempPlaintext|releaseTempPlaintext/.test(boot), false);
  });
});
